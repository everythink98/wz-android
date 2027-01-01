import type { SQLiteDatabase } from 'expo-sqlite';
import { isRecord } from '@/domain/shared/record';
import type { Category, Topic } from '@/domain/forum/models';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import { categoryKey, topicKey, userKey } from '@/domain/forum/entityKeys';
import {
  assertFollowAfterLegacyRemoval,
  newerDeletion,
  createEmptyReaderData,
  mergeReaderData,
  mergeReaderBackupSettings,
  followKey,
  followProfile,
  followRemovalKey,
  groupFollows,
  linuxDoUidRemovalPrefix,
  resolveFollowChange,
  MAX_DELETED_RECORDS,
  historyRetentionLimit,
  hasMissingStoredTopicTitle,
  hasPrivateFollowedTopics,
  privateReaderTopicKeys,
  readerCollections,
  readerDataVersion,
  topicSummaryForStorage,
  userSummary,
  sanitizeReaderSettings,
  readStoredReaderSnapshot,
  validateStoredReaderRecords,
  type FollowIdentityRow,
  type ReaderCollection,
  type ReaderData,
  type ReaderSettings,
  type TopicRecord,
  type FollowedUserRecord,
  type FollowedUserRow
} from '@/domain/reader/readerData';
import { MAX_BACKUP_JSON_BYTES, utf8ByteLength, type parseReaderBackupJson } from '@/domain/reader/readerBackup';
import {
  applyReaderSettings,
  historyChangedMessage,
  matchesConfirmedHistory,
  parseReaderCategoryFilter,
  readerCommandTargetsPrivateTopic,
  type ReaderCategory,
  type ReaderChange,
  type ReaderCommand,
  type ReaderPageRequest,
  type ReaderState
} from '@/domain/reader/readerRecordState';

type ReaderSql = Pick<SQLiteDatabase, 'execAsync' | 'getAllAsync' | 'getFirstAsync' | 'runAsync'>;
type StoredReaderRecord = TopicRecord | FollowedUserRecord;
interface ReaderMeta {
  status: 'cleanup_pending' | 'ready';
  settings: string;
  bytes: number;
  nextOrdinal: number;
}
type RecordRow = { kind: ReaderCollection; key: string; value: string; time: number; ordinal: number; bytes: number };
type CountRow = { kind: ReaderCollection; records: number; deleted: number };
type RecordCount = Pick<CountRow, 'kind' | 'records'>;
type MutableReaderMembership = Record<ReaderCollection, Record<string, true | string>>;
type PayloadRow = Pick<RecordRow, 'kind' | 'key' | 'value'>;
type SnapshotRow = PayloadRow & Pick<RecordRow, 'ordinal'>;
type SnapshotRows = { records: SnapshotRow[]; deleted: SnapshotRow[] };
type CleanupRow = PayloadRow & Pick<RecordRow, 'bytes'>;
type PriorRow = Pick<RecordRow, 'key' | 'value' | 'ordinal' | 'bytes'>;
type DeletionRow = Pick<RecordRow, 'key' | 'bytes'> & {
  markerValue: string | null;
  markerOrdinal: number | null;
  markerBytes: number | null;
};
interface PrivateReaderCleanup {
  privateKeys: Set<string>;
  followedUpdates: Omit<CleanupRow, 'kind'>[];
}

export const READER_DATABASE_VERSION = 4;
export const readerSchema = `
CREATE TABLE IF NOT EXISTS reader_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1), status TEXT NOT NULL,
  settings TEXT NOT NULL, bytes INTEGER NOT NULL, nextOrdinal INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reader_counts (kind TEXT PRIMARY KEY, records INTEGER NOT NULL, deleted INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reader_records (
  kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
  categoryKey TEXT NOT NULL, categoryLabel TEXT NOT NULL,
  time INTEGER NOT NULL, ordinal INTEGER NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY(kind, key)
);
CREATE INDEX IF NOT EXISTS reader_order ON reader_records(kind, time DESC, ordinal ASC);
CREATE INDEX IF NOT EXISTS reader_source_order ON reader_records(kind, source, time DESC, ordinal ASC);
CREATE INDEX IF NOT EXISTS reader_category_order ON reader_records(kind, categoryKey, time DESC, ordinal ASC);
CREATE INDEX IF NOT EXISTS reader_category_label ON reader_records(kind, categoryLabel, time DESC, ordinal ASC);
CREATE TABLE IF NOT EXISTS reader_deleted (
  kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  time INTEGER NOT NULL, ordinal INTEGER NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY(kind, key)
);
CREATE INDEX IF NOT EXISTS reader_deleted_order ON reader_deleted(kind, time DESC, ordinal ASC);
PRAGMA user_version = ${READER_DATABASE_VERSION};
`;

export async function readReaderMeta(sql: ReaderSql) {
  const meta = await sql.getFirstAsync<ReaderMeta>(
    'SELECT status, settings, bytes, nextOrdinal FROM reader_meta WHERE id = 1'
  );
  if (meta && meta.status !== 'ready' && meta.status !== 'cleanup_pending')
    throw new Error('本机资料状态不完整，未重置。');
  return meta;
}

// Local-only, optional on existing v4 databases. Keep this out of reader_meta so visits never rewrite a large index.
// A private backup can remove portable markers, never the original local clear of a public visit.
async function readHistoryClears(sql: ReaderSql) {
  const exists = await sql.getFirstAsync(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='reader_history_clears'"
  );
  if (!exists) return undefined;
  const row = await sql.getFirstAsync<{ value: string }>('SELECT value FROM reader_history_clears WHERE id = 1');
  const entries: unknown = row && JSON.parse(row.value);
  const invalid = '本机历史清空记录无效，未修改原资料。';
  if (!isRecord(entries)) throw new Error(invalid);
  const cleared = new Map<string, number>();
  for (const [key, time] of Object.entries(entries)) {
    if (!key || typeof time !== 'number' || !Number.isFinite(time) || time <= 0) throw new Error(invalid);
    cleared.set(key, time);
  }
  return cleared;
}

async function historyClearSnapshot(sql: ReaderSql, rows: DeletionRow[], time: number) {
  const previous = await readHistoryClears(sql);
  if (!previous) {
    await sql.execAsync(
      'CREATE TABLE reader_history_clears (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL)'
    );
  }
  const limit = historyRetentionLimit(rows.length, previous?.size);
  const cleared = new Map(rows.map(({ key }) => [key, time] as const));
  for (const [key, at] of previous ?? []) {
    if (cleared.size >= limit) break;
    if (!cleared.has(key)) cleared.set(key, at);
  }
  return JSON.stringify(Object.fromEntries(cleared));
}

export function parseStoredReaderSettings(
  json: string,
  decode: (value: Record<string, unknown>) => ReaderSettings = sanitizeReaderSettings
) {
  const settings: unknown = JSON.parse(json);
  if (!isRecord(settings)) throw new Error('本机资料设置格式无效，未重置。');
  return decode(settings);
}

function decodeRecordRows(rows: Pick<RecordRow, 'key' | 'value'>[]): Record<string, unknown> {
  // Reserved keys must remain visible to validation without mutating a prototype.
  const records: Record<string, unknown> = Object.create(null);
  for (const { key, value } of rows) records[key] = JSON.parse(value);
  return records;
}

function readerRecordIndex(record: StoredReaderRecord) {
  const source = 'topic' in record ? record.topic.source : record.user.source;
  const category = 'topic' in record ? record.topic.categoryId || record.topic.category || '' : '';
  const label = 'topic' in record ? record.topic.category || '' : '';
  const time = Date.parse('savedAt' in record ? record.savedAt : record.followedAt);
  return [source, categoryKey({ source, id: category }), label, time] as const;
}

function readerRowBytes(key: string, value: string) {
  return utf8ByteLength(`${JSON.stringify(key)}:${value}`);
}

// Capacity is measured against v2 JSON. Its user id may differ from the local follow key.
function backupRecordKey(key: string, value: StoredReaderRecord | string) {
  return typeof value !== 'string' && 'user' in value ? userKey(value.user) : key;
}

function snapshotPrefixOrdinals(keys: string[], prior: ReadonlyMap<string, SnapshotRow>, upperBound: number) {
  // Only the prefix ending at the last retained row has existing order constraints.
  // Walk backwards to fit inserted rows before their old neighbours.
  let end = prior.size ? keys.length : 0;
  while (end > 0 && !prior.has(keys[end - 1]!)) end--;
  const ordinals = new Array<number>(end);
  for (let index = end - 1; index >= 0; index--) {
    upperBound = Math.min(upperBound - 1, prior.get(keys[index]!)?.ordinal ?? Infinity);
    ordinals[index] = upperBound;
  }
  return ordinals;
}

const insertColumns = {
  records: ['kind', 'key', 'value', 'source', 'categoryKey', 'categoryLabel', 'time', 'ordinal', 'bytes'],
  deleted: ['kind', 'key', 'value', 'time', 'ordinal', 'bytes']
};

function readerInsertSql(table: keyof SnapshotRows, rows: number, conflict: 'reject' | 'keep-order' | 'restore-order') {
  const columns = insertColumns[table];
  const row = `(${columns.map(() => '?').join(',')})`;
  const values = Array<string>(rows).fill(row).join(',');
  const insert = `INSERT INTO reader_${table}(${columns.join(',')}) VALUES ${values}`;
  if (conflict === 'reject') return insert;
  const updated = columns.slice(2).filter((name) => name !== 'ordinal' || conflict === 'restore-order');
  return `${insert} ON CONFLICT(kind,key) DO UPDATE SET ${updated.map((name) => `${name}=excluded.${name}`).join(',')}`;
}

const upsertRecord = readerInsertSql('records', 1, 'keep-order');
const topicCollectionRows = `kind IN ('history', 'favorites')`;

// Keep the same binding budget as 50 complete nine-column records, even for key-only queries.
const maxReaderParameters = 450;
function* readerBatches<T>(items: readonly T[], size: number) {
  for (let offset = 0; offset < items.length; offset += size) yield items.slice(offset, offset + size);
}

// An empty collection adds no commas. Each nonempty collection adds one fewer comma than its row count.
const readerBytesWithoutSettings = utf8ByteLength(JSON.stringify({ ...createEmptyReaderData(), settings: {} })) - 2;
const readerBytesExpression = `${readerBytesWithoutSettings} + length(CAST(settings AS BLOB))
  + COALESCE((SELECT SUM(bytes) + COUNT(*) - COUNT(DISTINCT kind) FROM reader_records), 0)
  + COALESCE((SELECT SUM(bytes) + COUNT(*) - COUNT(DISTINCT kind) FROM reader_deleted), 0)`;

// 调用者只能执行一次完整的升级。清理前核对原账，清理后独立回读，再允许合并备份。
export async function upgradeReaderRecords(sql: ReaderSql, legacyPrivateKeys: ReadonlySet<string>) {
  const plan = await validatePrivateReaderCleanupInput(sql, legacyPrivateKeys);
  await removePrivateReaderRecords(sql, plan);
  await verifyPrivateReaderCleanup(sql, plan.privateKeys);
  return plan.privateKeys;
}

async function removePrivateReaderRecords(sql: ReaderSql, { privateKeys, followedUpdates }: PrivateReaderCleanup) {
  if (!privateKeys.size && !followedUpdates.length) return;
  for (const keys of readerBatches([...privateKeys], maxReaderParameters)) {
    const where = `${topicCollectionRows} AND key IN (${keys.map(() => '?').join(',')})`;
    await sql.runAsync(`DELETE FROM reader_deleted WHERE ${where}`, keys);
    await sql.runAsync(`DELETE FROM reader_records WHERE ${where}`, keys);
  }
  if (privateKeys.size) {
    await sql.runAsync(`UPDATE reader_counts SET
      records = (SELECT COUNT(*) FROM reader_records WHERE kind = reader_counts.kind),
      deleted = (SELECT COUNT(*) FROM reader_deleted WHERE kind = reader_counts.kind)`);
  }
  // The validated followed-user map contributes at most one replacement per key.
  for (const batch of readerBatches(followedUpdates, Math.floor(maxReaderParameters / 3))) {
    await sql.runAsync(
      `WITH updates(key,value,bytes) AS (VALUES ${batch.map(() => '(?,?,?)').join(',')})
       UPDATE reader_records SET value=updates.value, bytes=updates.bytes
       FROM updates WHERE kind='followedUsers' AND reader_records.key=updates.key`,
      batch.flatMap(({ key, value, bytes }) => [key, value, bytes])
    );
  }
  await sql.runAsync(`UPDATE reader_meta SET bytes = ${readerBytesExpression} WHERE id = 1`);
}

async function validateReaderCleanupAccounting(sql: ReaderSql) {
  const { settings, counts } = await readReaderHeader(sql);
  const rows = await sql.getAllAsync<RecordCount>('SELECT kind, COUNT(*) AS records FROM reader_records GROUP BY kind');
  verifyRecordCounts(counts, rows);
  const accounting = await sql.getFirstAsync<{ valid: number }>(
    `SELECT bytes = ${readerBytesExpression} AND NOT EXISTS (
      SELECT 1 FROM reader_counts
      WHERE deleted <> (SELECT COUNT(*) FROM reader_deleted WHERE kind = reader_counts.kind)
    ) AND NOT EXISTS (
      SELECT 1 FROM reader_deleted WHERE kind NOT IN (SELECT kind FROM reader_counts)
    ) AS valid FROM reader_meta WHERE id = 1`
  );
  if (!accounting?.valid) throw new Error('本机资料删除计数或字节数核对失败。');
  return settings;
}

async function validatePrivateReaderCleanupInput(
  sql: ReaderSql,
  knownPrivateKeys: ReadonlySet<string>
): Promise<PrivateReaderCleanup> {
  const settings = await validateReaderCleanupAccounting(sql);
  const records = await sql.getAllAsync<CleanupRow>('SELECT kind, key, value, bytes FROM reader_records');
  const deleted = await sql.getAllAsync<CleanupRow>('SELECT kind, key, value, bytes FROM reader_deleted');
  const groups = [records, deleted];
  if (groups.some((rows) => rows.some((row) => row.key === '__proto__'))) {
    throw new Error('本机资料记录或删除标记包含保留键，未修改原资料。');
  }
  const raw = decodeReaderSnapshot(settings, records, deleted);
  const {
    data: { followedUsers },
    privateTopicKeys: privateKeys
  } = readStoredReaderSnapshot(raw, knownPrivateKeys);
  for (const rows of groups) {
    for (const row of rows) {
      const key = rows === records && row.kind === 'followedUsers' ? userKey(followedUsers[row.key]!.user) : row.key;
      if (readerRowBytes(key, row.value) !== row.bytes) throw new Error('本机资料记录字节数核对失败，未修改原资料。');
    }
  }
  const followedUpdates: PrivateReaderCleanup['followedUpdates'] = [];
  for (const [key, record] of Object.entries(raw.followedUsers)) {
    if (!hasPrivateFollowedTopics(record, privateKeys)) continue;
    const value = JSON.stringify(followedUsers[key]);
    followedUpdates.push({ key, value, bytes: readerRowBytes(userKey(followedUsers[key]!.user), value) });
  }
  return { privateKeys, followedUpdates };
}

async function verifyPrivateReaderCleanup(sql: ReaderSql, knownPrivateKeys: ReadonlySet<string>) {
  await validateReaderCleanupAccounting(sql);
  const records = decodeReaderCollections(
    await sql.getAllAsync<PayloadRow>('SELECT kind, key, value FROM reader_records')
  );
  const deleted = knownPrivateKeys.size
    ? await sql.getAllAsync<{ key: string }>(`SELECT key FROM reader_deleted WHERE ${topicCollectionRows}`)
    : [];
  if (
    privateReaderTopicKeys(records).size ||
    Object.keys(records.favorites).some((key) => knownPrivateKeys.has(key)) ||
    Object.keys(records.history).some((key) => knownPrivateKeys.has(key)) ||
    deleted.some(({ key }) => knownPrivateKeys.has(key)) ||
    Object.values(records.followedUsers).some((record) => hasPrivateFollowedTopics(record, knownPrivateKeys))
  ) {
    throw new Error('本机私信清理核对失败。');
  }
}

function decodeReaderCollections(rows: PayloadRow[]): Record<ReaderCollection, Record<string, unknown>> {
  const groups: Record<ReaderCollection, PayloadRow[]> = { favorites: [], history: [], followedUsers: [] };
  for (const row of rows) groups[row.kind].push(row);
  return {
    favorites: decodeRecordRows(groups.favorites),
    history: decodeRecordRows(groups.history),
    followedUsers: decodeRecordRows(groups.followedUsers)
  };
}

function decodeReaderSnapshot(settings: ReaderSettings, records: PayloadRow[], deleted: PayloadRow[]) {
  if ([records, deleted].some((rows) => rows.some((row) => !readerCollections.includes(row.kind)))) {
    throw new Error('本机资料集合无法识别，未修改原资料。');
  }
  return {
    version: readerDataVersion,
    ...decodeReaderCollections(records),
    deletedRecords: decodeReaderCollections(deleted),
    settings
  };
}

async function readReaderHeader(sql: ReaderSql, current?: ReaderMeta) {
  const meta = current ?? (await readReaderMeta(sql));
  if (!meta) throw new Error('本机资料状态不完整，未重置。');
  const settings = parseStoredReaderSettings(meta.settings);
  const rows = await sql.getAllAsync<RecordCount>('SELECT kind, records FROM reader_counts');
  const missing = readerCollections.some((kind) => !rows.some((row) => row.kind === kind));
  if (rows.length !== readerCollections.length || missing) throw new Error('本机资料计数不完整，未重置。');
  const counts = { favorites: 0, history: 0, followedUsers: 0 };
  for (const { kind, records } of rows) counts[kind] = records;
  return { settings, counts };
}

function verifyRecordCounts(counts: ReaderState['counts'], rows: SnapshotRow[] | RecordCount[]) {
  const actual = { favorites: 0, history: 0, followedUsers: 0 };
  for (const row of rows) {
    if (!Object.hasOwn(actual, row.kind)) throw new Error('本机资料集合无法识别，未重置。');
    actual[row.kind] += 'records' in row ? row.records : 1;
  }
  if (readerCollections.some((kind) => actual[kind] !== counts[kind]))
    throw new Error('本机资料数量核对失败，未重置。');
}

export async function readVerifiedSnapshot(sql: ReaderSql, current?: ReaderMeta) {
  const { settings, counts } = await readReaderHeader(sql, current);
  const records = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_records ORDER BY ordinal'
  );
  verifyRecordCounts(counts, records);
  const deleted = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_deleted ORDER BY ordinal'
  );
  return {
    ...readStoredReaderSnapshot(decodeReaderSnapshot(settings, records, deleted)),
    rows: { records, deleted }
  };
}

// A NUL can be part of a key or the aggregate's marker for a long or non-text key.
function decodeReaderKeys(bytes: Uint8Array): string[] | undefined {
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return json.includes('\\u0000') ? undefined : JSON.parse(json);
  } catch {
    return undefined;
  }
}

async function readKeysByKind(sql: ReaderSql, kind: ReaderCollection): Promise<string[]> {
  // Some SQLite bindings truncate TEXT at NUL. Escape only those keys and keep native conversion for the rest.
  const rows = await sql.getAllAsync<{ key: string; quotedKey: string | null }>(
    `SELECT key, CASE WHEN typeof(key)='text' AND instr(key, char(0)) THEN json_quote(key) END AS quotedKey
     FROM reader_records WHERE kind=?`,
    kind
  );
  return rows.map(({ key, quotedKey }) => (quotedKey === null ? key : JSON.parse(quotedKey)));
}

const followFields = `key, json_extract(value, '$.user.source') AS source,
  json_extract(value, '$.user.id') AS id, json_extract(value, '$.user.username') AS username,
  CASE WHEN json_type(value, '$.user.linuxDoUserId') IN ('integer', 'real')
    THEN json_extract(value, '$.user.linuxDoUserId') END AS linuxDoUserId`;
// A projection can be discarded at any time. Keep only folded keys and their
// owners, never the directory. Compare revisions on the same connection only.
const revisionFields = 'total_changes() AS localWrites, (SELECT data_version FROM pragma_data_version) AS external';
type Revision = { localWrites: number; external: number };
type FollowProjection = Revision & { hidden?: string; linked?: ReadonlyMap<string, string> };
const followPages = new WeakMap<ReaderSql, FollowProjection>();

async function readLinuxDoFollows(sql: ReaderSql, revision: Revision) {
  const rows = await sql.getAllAsync<FollowIdentityRow>(
    `SELECT ${followFields} FROM reader_records WHERE kind='followedUsers' AND source='linuxdo'
     ORDER BY time DESC, ordinal ASC`
  );
  const { members, hidden, linked } = groupFollows(rows);
  const projection: FollowProjection = hidden.length
    ? { ...revision, hidden: JSON.stringify(hidden), linked }
    : revision;
  return { rows, members, hidden, projection };
}

export async function readReaderBootstrap(sql: ReaderSql) {
  const { settings, counts } = await readReaderHeader(sql);
  const membership: MutableReaderMembership = { favorites: {}, history: {}, followedUsers: {} };
  let projection: FollowProjection | undefined;
  // Imported numbered profiles can be stored under a username in existing v4 libraries.
  const hasProfileKeys = counts.followedUsers
    ? `EXISTS (SELECT 1 FROM reader_records WHERE kind='followedUsers' AND source='linuxdo'
        AND key <> 'linuxdo:' || json_extract(value,'$.user.id'))`
    : '0';
  const rows = await sql.getAllAsync<RecordCount & Revision & { keys: Uint8Array; profileKeys: number }>(
    `SELECT kind, COUNT(*) AS records, CAST(json_group_array(
       iif(typeof(key)='text' AND length(CAST(key AS BLOB))<=256, key, char(0))
     ) AS BLOB) AS keys, ${hasProfileKeys} AS profileKeys, ${revisionFields} FROM reader_records GROUP BY kind`
  );
  verifyRecordCounts(counts, rows);
  for (const { kind, keys, profileKeys, localWrites, external } of rows) {
    const ids = decodeReaderKeys(keys) ?? (await readKeysByKind(sql, kind));
    for (const id of ids) membership[kind][id] = true;
    if (kind !== 'followedUsers') continue;
    const revision = { localWrites, external };
    if (profileKeys || ids.some((key) => /^linuxdo:\d+$/.test(key))) {
      const index = await readLinuxDoFollows(sql, revision);
      for (const { key } of index.rows) delete membership.followedUsers[key];
      Object.assign(membership.followedUsers, index.members);
      counts.followedUsers -= index.hidden.length;
      projection = index.projection;
    } else {
      projection = revision;
    }
  }
  return { sql, projection, state: { ...membership, settings, counts } satisfies ReaderState };
}

// A rolled-back import can still advance total_changes(). Never publish its index.
export function publishReaderBootstrap(
  { sql, projection, state }: Awaited<ReturnType<typeof readReaderBootstrap>>,
  metadataWrites = 0
): ReaderState {
  if (projection) cacheProjection(sql, projection, metadataWrites);
  else followPages.delete(sql);
  return state;
}

// Carry forward only known, committed writes outside the follow collection.
// Triggers, rolled-back statements and other connections still invalidate.
function cacheProjection(sql: ReaderSql, projection: FollowProjection, directWrites: number) {
  followPages.set(sql, { ...projection, localWrites: projection.localWrites + directWrites });
}

export function publishReaderChange({
  sql,
  change,
  directWrites
}: Awaited<ReturnType<typeof ReaderTransaction.commit>>) {
  const projection = followPages.get(sql);
  if (projection && !change.changed.includes('followedUsers')) cacheProjection(sql, projection, directWrites);
  return change;
}

export interface ReaderPage {
  records: (TopicRecord | FollowedUserRow)[];
  next?: { time: number; ordinal: number };
}

async function followProjection(sql: ReaderSql) {
  // Read both local writes and other connections' commits inside this page's read transaction.
  const current = await sql.getFirstAsync<Revision>(`SELECT ${revisionFields}`);
  if (!current) throw new Error('本机资料变更状态无法核对');
  const previous = followPages.get(sql);
  if (previous?.localWrites === current.localWrites && previous.external === current.external) return previous;
  const { projection } = await readLinuxDoFollows(sql, current);
  followPages.set(sql, projection);
  return projection;
}

const hasCategoryId = `COALESCE(json_extract(value, '$.topic.categoryId'), '') <> ''`;

export async function readHistoryBaseline(
  sql: ReaderSql,
  key: string
): Promise<Pick<Topic, 'replyCount' | 'replyWatermark'> | undefined> {
  const row = await sql.getFirstAsync<{ value: string }>(
    "SELECT value FROM reader_records WHERE kind='history' AND key=?",
    key
  );
  if (!row) return;
  const { replyCount, replyWatermark } = JSON.parse(row.value).topic as Topic;
  return { replyCount, replyWatermark };
}

export async function readReaderCategories(
  sql: ReaderSql,
  request: Pick<ReaderPageRequest, 'collection' | 'sources'>
): Promise<ReaderCategory[]> {
  if (request.collection === 'followedUsers' || !request.sources.length) return [];
  // Group once by key so the common case can seek the latest timestamp and scan ordinal backwards.
  // For a subset, unary + keeps the value but lets SQLite filter with the source index first.
  const keys = sourceValues.every((source) => request.sources.includes(source))
    ? 'SELECT categoryKey, MAX(time) FROM records GROUP BY categoryKey'
    : 'SELECT +categoryKey, MAX(time) FROM enabled GROUP BY +categoryKey';
  const rows = await sql.getAllAsync<{
    source: Category['source'];
    categoryKey: string;
    categoryLabel: string;
  }>(
    `WITH records AS NOT MATERIALIZED (
       SELECT rowid AS id, source, categoryKey, categoryLabel, time, ordinal FROM reader_records WHERE kind = ?
     ), enabled AS NOT MATERIALIZED (
       SELECT * FROM records WHERE source IN (${request.sources.map(() => '?').join(',')}) AND categoryKey <> (source || ':')
     ), categories(k, latest) AS (${keys})
     SELECT source, categoryKey, categoryLabel FROM categories CROSS JOIN reader_records
     WHERE rowid = COALESCE(
       (SELECT id FROM enabled WHERE categoryKey = k AND categoryLabel <> ''
         AND time = latest ORDER BY ordinal DESC LIMIT 1),
       (SELECT id FROM enabled WHERE categoryKey = k AND categoryLabel <> ''
         AND time < latest ORDER BY time DESC, ordinal DESC LIMIT 1),
       (SELECT id FROM enabled WHERE categoryKey = k AND time = latest
         ORDER BY ordinal DESC LIMIT 1)
     ) ORDER BY source, categoryKey`,
    [request.collection, ...request.sources]
  );
  const categories = rows.map<ReaderCategory>((row) => {
    const id = row.categoryKey.slice(row.source.length + 1);
    return { source: row.source, id, name: row.categoryLabel || id };
  });
  // The old index uses the label as a fallback ID. An actual ID can also equal that label.
  const byName = new Map<string, ReaderCategory[]>();
  for (const category of categories) {
    const key = categoryKey({ source: category.source, id: category.name });
    const group = byName.get(key);
    if (group) group.push(category);
    else byName.set(key, [category]);
  }
  const ambiguous = [...byName].filter(([, group]) => group.length > 1 && group.some((item) => item.id === item.name));
  if (!ambiguous.length) return categories;
  // Only inspect payloads for colliding keys. Keep distinct real IDs separate, including after renames.
  const identified = new Set<string>();
  const nameOnly = new Set<string>();
  for (const batch of readerBatches(ambiguous, maxReaderParameters - 1)) {
    const ids = await sql.getAllAsync<{ categoryKey: string; hasId: number }>(
      `SELECT DISTINCT categoryKey, ${hasCategoryId} AS hasId FROM reader_records
       WHERE kind = ? AND categoryKey IN (${batch.map(() => '?').join(',')})`,
      [request.collection, ...batch.map(([key]) => key)]
    );
    for (const row of ids) (row.hasId ? identified : nameOnly).add(row.categoryKey);
  }
  const merged = new Set<ReaderCategory>();
  for (const [key, group] of ambiguous) {
    if (!nameOnly.has(key)) continue;
    const legacy = group.find((item) => item.id === item.name)!;
    if (identified.has(key)) {
      legacy.match = 'id';
      categories.push({ ...legacy, match: 'name' });
    } else if (group.length === 2) {
      group.find((item) => item !== legacy)!.legacyCategoryKey = key;
      merged.add(legacy);
    } else legacy.match = 'name';
  }
  return categories.filter((category) => !merged.has(category));
}

export function readerPageQuery(request: ReaderPageRequest, hidden?: string) {
  // A qualified category belongs to one site. Apply that restriction once so both category indexes
  // can still seek the requested timestamp and ordinal without competing source predicates.
  const { match, key } = parseReaderCategoryFilter(request.category);
  const categorySource =
    request.collection !== 'followedUsers' && request.category !== 'all'
      ? sourceValues.find((source) => key.startsWith(`${source}:`))
      : undefined;
  const sources = [...new Set(request.sources)].filter(
    (source) =>
      (request.source === 'all' || source === request.source) && (!categorySource || categorySource === source)
  );
  if (!sources.length) return null;
  const params: Record<string, string | number> = { $kind: request.collection };
  let select = 'SELECT value, time, ordinal, key FROM reader_records WHERE kind = $kind';
  if (hidden) {
    params.$hidden = hidden;
    select += ' AND key NOT IN (SELECT value FROM json_each($hidden))';
  }
  let branches = [select];
  if (!sourceValues.every((source) => sources.includes(source))) {
    const names = sources.map((source, index) => {
      const name = `$source${index}`;
      params[name] = source;
      return name;
    });
    // Merge ordered per-source seeks when disabled sources occupy most of the global time index.
    if (request.category === 'all' && names.length > 1) {
      branches = names.map((name) => `${select} AND source = ${name}`);
    } else {
      select += ` AND source IN (${names.join(',')})`;
      branches = [select];
    }
  }
  // Seek each index separately. A legacy label can also match the category key of the same row.
  if (match && categorySource) {
    params.$category = key;
    params.$hasId = match === 'id' ? 1 : 0;
    branches = [`${select} AND categoryKey = $category AND (${hasCategoryId}) = $hasId`];
  } else if (request.collection !== 'followedUsers' && request.category !== 'all') {
    params.$category = request.category;
    branches = [
      `${select} AND categoryKey = $category`,
      `${select} AND categoryLabel = $category AND categoryKey <> $category`
    ];
    if (
      categorySource &&
      request.legacyCategoryKey?.startsWith(`${categorySource}:`) &&
      request.legacyCategoryKey !== request.category
    ) {
      params.$legacyCategory = request.legacyCategoryKey;
      branches.push(`${select} AND categoryKey = $legacyCategory AND categoryLabel <> $category`);
    }
  }
  if (request.after) {
    params.$time = request.after.time;
    params.$ordinal = request.after.ordinal;
    branches = branches.flatMap((query) => [
      `${query} AND time = $time AND ordinal > $ordinal`,
      `${query} AND time < $time`
    ]);
  }
  return { query: `${branches.join(' UNION ALL ')} ORDER BY time DESC, ordinal ASC LIMIT 51`, params };
}

export async function readReaderPage(sql: ReaderSql, request: ReaderPageRequest): Promise<ReaderPage> {
  const legacy =
    request.collection === 'followedUsers' &&
    request.sources.includes('linuxdo') &&
    (request.source === 'all' || request.source === 'linuxdo');
  const projection = legacy ? await followProjection(sql) : undefined;
  const statement = readerPageQuery(request, projection?.hidden);
  if (!statement) return { records: [] };
  const rows = await sql.getAllAsync<Pick<RecordRow, 'value' | 'time' | 'ordinal' | 'key'>>(
    statement.query,
    statement.params
  );
  const page = rows.slice(0, 50);
  const last = page[page.length - 1];
  const records = decodeRecordRows(page);
  const missingTitles =
    request.collection === 'followedUsers' ? [] : page.filter(({ key }) => hasMissingStoredTopicTitle(records[key]));
  const counterparts = missingTitles.length
    ? decodeRecordRows(
        await sql.getAllAsync<Pick<RecordRow, 'key' | 'value'>>(
          `SELECT key, value FROM reader_records WHERE kind = ? AND key IN (${missingTitles.map(() => '?').join(',')})`,
          [request.collection === 'history' ? 'favorites' : 'history', ...missingTitles.map(({ key }) => key)]
        )
      )
    : undefined;
  return {
    records: validateStoredReaderRecords(request.collection, records, counterparts, projection?.linked),
    ...(rows.length > 50 && last ? { next: { time: last.time, ordinal: last.ordinal } } : {})
  };
}

function visitRecord(
  command: Extract<ReaderCommand, { type: 'visit' }>,
  previous: TopicRecord | undefined,
  saved: TopicRecord | undefined
): TopicRecord {
  const topic = topicSummaryForStorage(command.topic, previous?.topic, saved?.topic);
  const known =
    previous?.topic && !previous.topic.isSummaryPlaceholder ? previous.topic : (saved?.topic ?? previous?.topic);
  return {
    ...previous,
    topic: topic.isSummaryPlaceholder && known ? topicSummaryForStorage(known, topic) : topic,
    savedAt: command.at,
    visitCount: Math.min(Number.MAX_SAFE_INTEGER, (previous?.visitCount ?? 0) + 1)
  };
}

// Budget for the whole settings object, including source preferences and both local font identifiers.
const SETTINGS_BUDGET_BYTES = 1024;

// One transaction owns both record changes and their byte/count deltas.
export class ReaderTransaction {
  private directWrites = 0;
  readonly change: ReaderChange = { membership: [], counts: {}, changed: [] };
  private readonly changed = new Set<ReaderCollection>();
  private readonly membership = new Map<string, ReaderChange['membership'][number]>();
  private readonly dirtyCounts = new Set<ReaderCollection>();
  private readonly meta: ReaderMeta;
  private readonly counts: Record<ReaderCollection, CountRow>;
  private constructor(
    private readonly sql: ReaderSql,
    private readonly original: ReaderMeta,
    rows: CountRow[]
  ) {
    this.meta = { ...original };
    this.counts = Object.fromEntries(rows.map((row) => [row.kind, row])) as Record<ReaderCollection, CountRow>;
  }

  static async open(sql: ReaderSql, current?: ReaderMeta) {
    const meta = current ?? (await readReaderMeta(sql));
    if (!meta) throw new Error('本机资料尚未完成迁移。');
    const rows = await sql.getAllAsync<CountRow>('SELECT kind, records, deleted FROM reader_counts');
    return new ReaderTransaction(sql, meta, rows);
  }

  static async initialize(sql: ReaderSql, snapshot: ReaderData, previousBytes: number) {
    const { settings } = snapshot;
    const empty = { ...createEmptyReaderData(), settings };
    await sql.runAsync(
      'INSERT INTO reader_meta(id,status,settings,bytes,nextOrdinal) VALUES(1,?,?,?,1)',
      'cleanup_pending',
      JSON.stringify(settings),
      utf8ByteLength(JSON.stringify(empty))
    );
    for (const kind of readerCollections)
      await sql.runAsync('INSERT INTO reader_counts(kind,records,deleted) VALUES(?,0,0)', kind);
    const writer = await ReaderTransaction.open(sql);
    if (readerCollections.some((kind) => writer.counts[kind].records || writer.counts[kind].deleted))
      throw new Error('拒绝覆盖已存在的迁移资料。');
    await writer.writeSnapshot(snapshot, { records: [], deleted: [] }, previousBytes);
  }

  private mark(kind: ReaderCollection, key: string, present: boolean, followName?: string) {
    this.changed.add(kind);
    this.membership.set(`${kind}/${key}`, { collection: kind, key, present, ...(followName ? { followName } : {}) });
  }

  private async write(statement: string, params: (string | number | null)[]) {
    const { changes } = await this.sql.runAsync(statement, params);
    this.directWrites += changes;
  }

  // Updating a topic can use both summaries. Only the target collection can lose a deletion marker.
  private async readForWrite(key: string, target: 'favorites' | 'history' | 'topic-summary') {
    const restore = target !== 'topic-summary';
    const marker = restore
      ? "UNION ALL SELECT 'deleted', key, value, ordinal, bytes FROM reader_deleted WHERE kind = ? AND key = ?"
      : '';
    type Kind = ReaderCollection | 'deleted';
    const rows = await this.sql.getAllAsync<PriorRow & { kind: Kind }>(
      `SELECT kind, key, value, ordinal, bytes FROM reader_records WHERE ${topicCollectionRows} AND key = ? ${marker}`,
      restore ? [key, target, key] : [key]
    );
    const prior: Partial<Record<Kind, PriorRow>> = {};
    for (const row of rows) prior[row.kind] = row;
    return prior;
  }

  private accountWrite(kind: ReaderCollection, column: keyof SnapshotRows, bytes: number, oldBytes?: number | null) {
    this.meta.bytes += bytes - (oldBytes ?? 0);
    if (oldBytes !== undefined && oldBytes !== null) return;
    // Only the first entry in a collection has no preceding comma in the JSON backup.
    if (this.counts[kind][column] > 0) this.meta.bytes++;
    this.counts[kind][column]++;
    this.dirtyCounts.add(kind);
  }

  private async put(kind: ReaderCollection, key: string, value: StoredReaderRecord, old?: PriorRow) {
    const json = JSON.stringify(value);
    if (old?.value === json) return;
    const bytes = readerRowBytes(backupRecordKey(key, value), json);
    this.accountWrite(kind, 'records', bytes, old?.bytes);
    const ordinal = old?.ordinal ?? this.meta.nextOrdinal++;
    await this.write(upsertRecord, [kind, key, json, ...readerRecordIndex(value), ordinal, bytes]);
    this.mark(kind, key, true);
  }

  private async removeRows(
    kind: ReaderCollection,
    rows: Pick<RecordRow, 'key' | 'bytes'>[],
    target: 'records' | 'deleted' | 'all-records'
  ) {
    const column = target === 'deleted' ? 'deleted' : 'records';
    for (const row of rows) {
      this.meta.bytes -= row.bytes + (this.counts[kind][column] > 1 ? 1 : 0);
      this.counts[kind][column]--;
      if (column === 'records') this.mark(kind, row.key, false);
    }
    this.dirtyCounts.add(kind);
    if (target === 'all-records') {
      await this.write('DELETE FROM reader_records WHERE kind = ?', [kind]);
      return;
    }
    await this.deleteKeys(kind, column, rows);
  }

  private async deleteKeys(kind: ReaderCollection, column: keyof SnapshotRows, rows: { key: string }[]) {
    for (const batch of readerBatches(rows, maxReaderParameters - 1)) {
      const keys = batch.map((row) => row.key);
      await this.write(`DELETE FROM reader_${column} WHERE kind = ? AND key IN (${keys.map(() => '?').join(',')})`, [
        kind,
        ...keys
      ]);
    }
  }

  private async trim(kind: ReaderCollection, column: keyof SnapshotRows, limit: number) {
    const excess = this.counts[kind][column] - limit;
    if (excess <= 0) return;
    const rows = await this.sql.getAllAsync<Pick<RecordRow, 'key' | 'bytes'>>(
      `SELECT key, bytes FROM reader_${column} WHERE kind = ? ORDER BY time ASC, ordinal DESC LIMIT ?`,
      kind,
      excess
    );
    await this.removeRows(kind, rows, column);
  }

  private async rowsToDelete(kind: ReaderCollection, keys: readonly string[] | 'all') {
    const select = `SELECT r.key, r.bytes, d.value AS markerValue, d.ordinal AS markerOrdinal, d.bytes AS markerBytes
      FROM reader_records r LEFT JOIN reader_deleted d ON d.kind = r.kind AND d.key = r.key
      WHERE r.kind = ?`;
    if (keys === 'all') return this.sql.getAllAsync<DeletionRow>(`${select} ORDER BY r.key`, kind);
    const unique = [...new Set(keys)];
    const rows: DeletionRow[] = [];
    for (const batch of readerBatches(unique, maxReaderParameters - 1)) {
      const records = await this.sql.getAllAsync<DeletionRow>(
        `${select} AND r.key IN (${batch.map(() => '?').join(',')})`,
        [kind, ...batch]
      );
      // Tied deletion times use command order, independent of the index order returned by SQLite.
      const byKey = new Map(records.map((row) => [row.key, row]));
      for (const key of batch) {
        const row = byKey.get(key);
        if (row) rows.push(row);
      }
    }
    return rows;
  }

  private async deleteRecords(command: Extract<ReaderCommand, { type: 'delete' | 'clear-history' }>) {
    const { at } = command;
    const clear = command.type === 'clear-history';
    const kind = clear ? 'history' : command.collection;
    const rows = await this.rowsToDelete(kind, clear ? 'all' : command.keys);
    if (
      clear &&
      !matchesConfirmedHistory(
        command.confirmedHistory,
        rows.map((row) => row.key)
      )
    )
      throw new Error(historyChangedMessage);
    if (!rows.length) return;
    const time = Date.parse(at);
    if (clear) {
      await this.write(
        'INSERT INTO reader_history_clears(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
        [await historyClearSnapshot(this.sql, rows, time)]
      );
    }
    await this.removeRows(kind, rows, clear ? 'all-records' : 'records');
    await this.writeDeletionMarkers(kind, at, rows);
  }

  private async writeDeletionMarkers(kind: ReaderCollection, at: string, markers: Omit<DeletionRow, 'bytes'>[]) {
    const time = Date.parse(at);
    const json = JSON.stringify(at);
    let appended = 0;
    const width = insertColumns.deleted.length;
    for (const batch of readerBatches(markers, Math.floor(maxReaderParameters / width))) {
      const params: (string | number)[] = [];
      for (const row of batch) {
        if (row.markerValue === json) continue;
        const ordinal = row.markerOrdinal ?? this.meta.nextOrdinal++;
        // All new markers tie on time. Later ones still consume their ordinal but cannot survive trim.
        if (row.markerOrdinal === null) {
          appended++;
          if (appended > MAX_DELETED_RECORDS) continue;
        }
        const bytes = readerRowBytes(row.key, json);
        this.accountWrite(kind, 'deleted', bytes, row.markerBytes);
        params.push(kind, row.key, json, time, ordinal, bytes);
      }
      if (params.length) {
        await this.write(readerInsertSql('deleted', params.length / width, 'keep-order'), params);
      }
    }
    await this.trim(kind, 'deleted', MAX_DELETED_RECORDS);
  }

  private async updateFollow(command: Extract<ReaderCommand, { type: 'follow' | 'unfollow' }>) {
    const kind = 'followedUsers';
    const selected = command.type === 'unfollow' ? command.record : undefined;
    const user = command.type === 'follow' ? followProfile(command.user) : command.record.user;
    const raw = userKey(user);
    const marker = followRemovalKey(user);
    const params: Record<string, string> = { $raw: raw, $name: followKey(user), $marker: marker };
    const linuxDo = user.source === 'linuxdo';
    if (linuxDo) {
      params.$username = user.username;
      params.$id = user.id;
      params.$uidPrefix = linuxDoUidRemovalPrefix;
    }
    // Include the stored name of a confirmed id, even when the live profile has been renamed.
    const related = linuxDo
      ? `OR (source='linuxdo' AND json_extract(value,'$.user.username') IN (
          SELECT $username UNION ALL
          SELECT json_extract(value,'$.user.username') FROM reader_records
          WHERE kind='followedUsers' AND source='linuxdo' AND json_extract(value,'$.user.id')=$id
        ))`
      : '';
    // A folded numbered row may contribute an id absent from the selected profile.
    const relatedRemovals = linuxDo
      ? `OR key IN (SELECT $uidPrefix || id FROM candidates
          UNION ALL SELECT 'linuxdo:' || id FROM candidates
          UNION ALL SELECT 'linuxdo:' || username FROM candidates)`
      : '';
    // Read only candidate identities, timestamps and their deletion markers in one trip.
    type Entry = FollowIdentityRow & { bytes: number; at: string; ordinal: number; deleted: number };
    const rows = await this.sql.getAllAsync<Entry>(
      `WITH candidates AS (
        SELECT ${followFields}, bytes, json_extract(value,'$.followedAt') AS at, ordinal, time
        FROM reader_records WHERE kind='followedUsers' AND (key IN ($raw,$name) ${related})
      )
      SELECT *, 0 AS deleted FROM candidates
      UNION ALL
      SELECT key, NULL, NULL, NULL, NULL, bytes, value, ordinal, time, 1 FROM reader_deleted
      WHERE kind='followedUsers' AND (key IN ($raw,$name,$marker) ${relatedRemovals})
      ORDER BY time DESC, ordinal ASC`,
      params
    );
    const records = rows.filter((row) => !row.deleted);
    const deleted = rows.filter((row) => row.deleted);
    const change = resolveFollowChange(records, user, selected);
    if (!change) return;
    const { members: before, group, markerKeys } = change;
    const updateMembers = (remaining: FollowIdentityRow[]) => {
      const { members } = groupFollows(remaining);
      for (const key of Object.keys(before)) if (!members[key]) this.mark(kind, key, false);
      for (const [key, alias] of Object.entries(members))
        if (before[key] !== alias) this.mark(kind, key, true, alias === true ? undefined : alias);
    };
    if (command.type === 'follow' && command.enabled) {
      if (group.length) return;
      const legacy = marker !== raw && deleted.find((row) => row.key === raw);
      if (legacy) assertFollowAfterLegacyRemoval(command.at, JSON.parse(legacy.at));
      // Only imported profiles can retain historical activity.
      await this.put(kind, raw, { user: userSummary({ ...user, topics: [] }), followedAt: command.at });
      updateMembers([{ key: raw, ...user }, ...records]);
      const replaced = deleted.filter((row) => row.key === marker);
      if (replaced.length) await this.removeRows(kind, replaced, 'deleted');
      return;
    }
    if (!group.length) return;
    await this.removeRows(kind, group, 'records');
    const markers = [...markerKeys].flatMap((key) => {
      const old = deleted.find((row) => row.key === key);
      if (old && !newerDeletion(command.at, JSON.parse(old.at))) return [];
      return {
        key,
        markerValue: old?.at ?? null,
        markerOrdinal: old?.ordinal ?? null,
        markerBytes: old?.bytes ?? null
      };
    });
    await this.writeDeletionMarkers(kind, command.at, markers);
    updateMembers(records.filter((row) => !group.includes(row)));
  }

  private async updateTopic(command: Extract<ReaderCommand, { type: 'visit' | 'topic-summary' }>) {
    if (command.type === 'topic-summary' && command.topic.isSummaryPlaceholder) return;
    const key = topicKey(command.topic);
    const { history, favorites, deleted } = await this.readForWrite(
      key,
      command.type === 'visit' ? 'history' : 'topic-summary'
    );
    const previous: TopicRecord | undefined = history ? JSON.parse(history.value) : undefined;
    const saved: TopicRecord | undefined = favorites ? JSON.parse(favorites.value) : undefined;
    const historyLimit = historyRetentionLimit(this.counts.history.records);
    if (command.type === 'visit') {
      const record = visitRecord(command, previous, saved);
      await this.put('history', key, record, history);
      if (deleted) await this.removeRows('history', [deleted], 'deleted');
    } else if (history && previous) {
      const topic = topicSummaryForStorage(command.topic, previous.topic, saved?.topic);
      await this.put('history', key, { ...previous, topic }, history);
    }
    if (favorites && saved && command.topic.isSummaryPlaceholder !== true) {
      const topic = topicSummaryForStorage(command.topic, saved.topic, previous?.topic);
      await this.put('favorites', key, { ...saved, topic }, favorites);
    }
    if (command.type === 'visit') await this.trim('history', 'records', historyLimit);
  }

  static async commit(sql: ReaderSql, command: ReaderCommand) {
    const writer = await ReaderTransaction.open(sql);
    await writer.apply(command);
    const change = await writer.finish({ reserveForSettings: command.type !== 'settings' });
    return { sql, change, directWrites: writer.directWrites };
  }

  private async apply(command: ReaderCommand) {
    if (readerCommandTargetsPrivateTopic(command)) return;
    switch (command.type) {
      case 'topic-summary':
      case 'visit':
        return this.updateTopic(command);
      case 'settings':
        this.setSettings(applyReaderSettings(parseStoredReaderSettings(this.meta.settings), command.patch));
        return;
      case 'delete':
      case 'clear-history':
        return this.deleteRecords(command);
      case 'follow':
      case 'unfollow':
        return this.updateFollow(command);
      case 'favorite': {
        const kind = 'favorites';
        const key = topicKey(command.topic);
        if (!command.enabled)
          return this.deleteRecords({ type: 'delete', collection: kind, keys: [key], at: command.at });
        const prior = await this.readForWrite(key, kind);
        if (!prior[kind]) {
          const previous: TopicRecord | undefined = prior.history ? JSON.parse(prior.history.value) : undefined;
          const topic = topicSummaryForStorage(command.topic, previous?.topic);
          await this.put(kind, key, { topic, savedAt: command.at });
        }
        if (prior.deleted) await this.removeRows(kind, [prior.deleted], 'deleted');
      }
    }
  }

  private setSettings(settings: ReaderSettings) {
    const json = JSON.stringify(settings);
    if (json === this.meta.settings) return;
    this.meta.bytes += utf8ByteLength(json) - utf8ByteLength(this.meta.settings);
    this.meta.settings = json;
    this.change.settings = settings;
  }

  static async merge(
    sql: ReaderSql,
    current: ReaderMeta,
    backup: ReturnType<typeof parseReaderBackupJson>,
    excluded: ReadonlySet<string>
  ) {
    const writer = await ReaderTransaction.open(sql, current);
    if (backup.kind === 'settings') {
      writer.setSettings(mergeReaderBackupSettings(parseStoredReaderSettings(current.settings), backup));
      await writer.finish();
      return;
    }
    const snapshot = await readVerifiedSnapshot(sql, current);
    for (const key of excluded) snapshot.privateTopicKeys.add(key);
    const merged = mergeReaderData(snapshot, backup, await readHistoryClears(sql));
    await writer.writeSnapshot(merged, snapshot.rows);
  }

  async writeSnapshot(snapshot: ReaderData, stored: SnapshotRows, previousBytes = this.original.bytes) {
    this.setSettings(snapshot.settings);
    let bytes = readerBytesWithoutSettings + utf8ByteLength(this.meta.settings);
    for (const kind of readerCollections) {
      for (const column of ['records', 'deleted'] as const) {
        bytes += await this.writeSnapshotCollection(kind, column, snapshot, stored);
      }
    }
    this.meta.bytes = bytes;
    await this.finish({ previousBytes });
  }

  private async writeSnapshotCollection(
    kind: ReaderCollection,
    column: keyof SnapshotRows,
    snapshot: ReaderData,
    rows: SnapshotRows
  ) {
    const values = column === 'records' ? snapshot[kind] : snapshot.deletedRecords[kind];
    const prior = new Map<string, SnapshotRow>();
    const removed: SnapshotRow[] = [];
    for (const row of rows[column]) {
      if (row.kind !== kind) continue;
      if (Object.hasOwn(values, row.key)) prior.set(row.key, row);
      else removed.push(row);
    }
    if (removed.length) await this.deleteKeys(kind, column, removed);

    const keys = Object.keys(values);
    const ordinals = snapshotPrefixOrdinals(keys, prior, this.meta.nextOrdinal);
    const width = insertColumns[column].length;
    const batchLimit = Math.floor(maxReaderParameters / width);
    const conflict = prior.size || removed.length ? 'restore-order' : 'reject';
    let params: (string | number)[] = [];
    let collectionBytes = Math.max(0, keys.length - 1);
    // Unchanged rows need an exact aggregate byte count, not individual encoder allocations.
    let unchanged = '';
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const value = values[key]!;
      const old = prior.get(key);
      const ordinal = ordinals[index] ?? this.meta.nextOrdinal++;
      const json = JSON.stringify(value);
      const portableKey = backupRecordKey(key, value);
      if (old?.ordinal === ordinal && old.value === json) {
        unchanged += `${JSON.stringify(portableKey)}:${json}`;
        if (unchanged.length >= 32 * 1024) {
          collectionBytes += utf8ByteLength(unchanged);
          unchanged = '';
        }
      } else {
        const bytes = readerRowBytes(portableKey, json);
        collectionBytes += bytes;
        params.push(kind, key, json);
        if (typeof value === 'string') {
          params.push(Date.parse(value), ordinal, bytes);
        } else {
          params.push(...readerRecordIndex(value), ordinal, bytes);
        }
      }
      const batchSize = params.length / width;
      if (batchSize === batchLimit || (index === keys.length - 1 && batchSize)) {
        await this.write(readerInsertSql(column, batchSize, conflict), params);
        params = [];
      }
    }
    if (this.counts[kind][column] !== keys.length) {
      this.counts[kind][column] = keys.length;
      this.dirtyCounts.add(kind);
    }
    return collectionBytes + (unchanged ? utf8ByteLength(unchanged) : 0);
  }

  private async finish({
    previousBytes = this.original.bytes,
    reserveForSettings = false
  }: {
    previousBytes?: number;
    reserveForSettings?: boolean;
  } = {}) {
    const { bytes, nextOrdinal } = this.meta;
    if (bytes > previousBytes) {
      const reserve = reserveForSettings ? Math.max(0, SETTINGS_BUDGET_BYTES - utf8ByteLength(this.meta.settings)) : 0;
      if (bytes > MAX_BACKUP_JSON_BYTES - reserve) {
        const reason = bytes > MAX_BACKUP_JSON_BYTES ? '本机资料超过备份容量' : '需为设置保留空间';
        throw new Error(`${reason}，未保存。当前占用 ${previousBytes} 字节，请先清理不需要的收藏、关注或历史记录。`);
      }
    }
    const settings = this.meta.settings === this.original.settings ? null : this.meta.settings;
    if (settings !== null || bytes !== this.original.bytes || nextOrdinal !== this.original.nextOrdinal) {
      await this.write('UPDATE reader_meta SET settings=COALESCE(?,settings),bytes=?,nextOrdinal=? WHERE id=1', [
        settings,
        bytes,
        nextOrdinal
      ]);
    }
    for (const kind of this.dirtyCounts) {
      await this.write('UPDATE reader_counts SET records=?,deleted=? WHERE kind=?', [
        this.counts[kind].records,
        this.counts[kind].deleted,
        kind
      ]);
    }
    this.change.changed = [...this.changed];
    this.change.membership = [...this.membership.values()];
    // Follow membership is projected from identities, while SQLite counts physical rows.
    for (const kind of this.changed) if (kind !== 'followedUsers') this.change.counts[kind] = this.counts[kind].records;
    return this.change;
  }
}
