import type { SQLiteDatabase } from 'expo-sqlite';
import { isRecord } from '@/domain/forum/html';
import type { Category } from '@/domain/forum/models';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import {
  createEmptyReaderData,
  MAX_DELETED_RECORDS,
  historyRetentionLimit,
  hasMissingStoredTopicTitle,
  hasPrivateFollowedTopics,
  privateReaderTopicKeys,
  readerDataVersion,
  topicKey,
  topicSummaryForStorage,
  userKey,
  userSummary,
  sanitizeReaderSettings,
  readStoredReaderSnapshot,
  validateStoredReaderRecords,
  type ReaderData,
  type ReaderSettings,
  type TopicRecord,
  type FollowedUserRecord
} from '@/domain/reader/readerData';
import { MAX_BACKUP_JSON_BYTES, utf8ByteLength } from '@/domain/reader/readerBackup';
import {
  applyReaderSettings,
  historyChangedMessage,
  matchesConfirmedHistory,
  readerCollections,
  readerCommandTargetsPrivateTopic,
  type ReaderChange,
  type ReaderCollection,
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
type MutableReaderMembership = Record<ReaderCollection, Record<string, true>>;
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
  privateKeys: string[];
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
  return sql.getFirstAsync<ReaderMeta>('SELECT status, settings, bytes, nextOrdinal FROM reader_meta WHERE id = 1');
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
  return [source, `${source}:${category}`, label, time] as const;
}

function readerRowBytes(key: string, value: string) {
  return utf8ByteLength(`${JSON.stringify(key)}:${value}`);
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

export async function removePrivateReaderRecords(
  sql: ReaderSql,
  { privateKeys, followedUpdates }: PrivateReaderCleanup
) {
  if (!privateKeys.length && !followedUpdates.length) return;
  for (const keys of readerBatches(privateKeys, maxReaderParameters)) {
    const where = `${topicCollectionRows} AND key IN (${keys.map(() => '?').join(',')})`;
    await sql.runAsync(`DELETE FROM reader_deleted WHERE ${where}`, keys);
    await sql.runAsync(`DELETE FROM reader_records WHERE ${where}`, keys);
  }
  if (privateKeys.length) {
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

export async function validatePrivateReaderCleanupInput(
  sql: ReaderSql,
  knownPrivateKeys?: ReadonlySet<string>
): Promise<PrivateReaderCleanup> {
  const settings = await validateReaderCleanupAccounting(sql);
  const records = await sql.getAllAsync<CleanupRow>('SELECT kind, key, value, bytes FROM reader_records');
  const deleted = await sql.getAllAsync<CleanupRow>('SELECT kind, key, value, bytes FROM reader_deleted');
  const groups = [records, deleted];
  if (groups.some((rows) => rows.some((row) => row.key === '__proto__'))) {
    throw new Error('本机资料记录或删除标记包含保留键，未修改原资料。');
  }
  // The logical total has been checked against the registered bytes. Verify those against raw storage before decoding.
  if (groups.some((rows) => rows.some((row) => readerRowBytes(row.key, row.value) !== row.bytes))) {
    throw new Error('本机资料记录字节数核对失败，未修改原资料。');
  }
  const raw = decodeReaderSnapshot(settings, records, deleted);
  const {
    data: { followedUsers },
    privateTopicKeys: privateKeys
  } = readStoredReaderSnapshot(raw, knownPrivateKeys);
  const followedUpdates: PrivateReaderCleanup['followedUpdates'] = [];
  for (const [key, record] of Object.entries(raw.followedUsers)) {
    if (!hasPrivateFollowedTopics(record, privateKeys)) continue;
    const value = JSON.stringify(followedUsers[key]);
    followedUpdates.push({ key, value, bytes: readerRowBytes(key, value) });
  }
  return { privateKeys: [...privateKeys], followedUpdates };
}

export async function verifyPrivateReaderCleanup(sql: ReaderSql, knownPrivateKeys: ReadonlySet<string>) {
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

async function readSnapshot(sql: ReaderSql, settings: ReaderSettings, counts?: ReaderState['counts']) {
  const records = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_records ORDER BY ordinal'
  );
  if (counts) verifyRecordCounts(counts, records);
  const deleted = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_deleted ORDER BY ordinal'
  );
  return {
    ...readStoredReaderSnapshot(decodeReaderSnapshot(settings, records, deleted)),
    rows: { records, deleted }
  };
}

export async function readReaderSnapshot(sql: ReaderSql): Promise<ReaderData> {
  const meta = await readReaderMeta(sql);
  if (!meta) throw new Error('本机资料尚未完成迁移。');
  const snapshot = await readSnapshot(sql, parseStoredReaderSettings(meta.settings));
  return snapshot.data;
}

async function readReaderHeader(sql: ReaderSql, current?: ReaderMeta) {
  const meta = current ?? (await readReaderMeta(sql));
  if (!meta || !['ready', 'cleanup_pending'].includes(meta.status)) throw new Error('本机资料状态不完整，未重置。');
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
  return readSnapshot(sql, settings, counts);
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

export async function readReaderBootstrap(sql: ReaderSql): Promise<ReaderState> {
  const { settings, counts } = await readReaderHeader(sql);
  const membership: MutableReaderMembership = { favorites: {}, history: {}, followedUsers: {} };
  const rows = await sql.getAllAsync<RecordCount & { keys: Uint8Array }>(
    `SELECT kind, COUNT(*) AS records, CAST(json_group_array(
       iif(typeof(key)='text' AND length(CAST(key AS BLOB))<=256, key, char(0))
     ) AS BLOB) AS keys FROM reader_records GROUP BY kind`
  );
  verifyRecordCounts(counts, rows);
  for (const { kind, keys } of rows) {
    const ids = decodeReaderKeys(keys) ?? (await readKeysByKind(sql, kind));
    for (const id of ids) membership[kind][id] = true;
  }
  return { ...membership, settings, counts };
}

export interface ReaderPage {
  records: StoredReaderRecord[];
  next?: { time: number; ordinal: number };
}

export async function readReaderCategories(
  sql: ReaderSql,
  request: Pick<ReaderPageRequest, 'collection' | 'sources'>
): Promise<Category[]> {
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
  return rows.map((row) => {
    const id = row.categoryKey.slice(row.source.length + 1);
    return { source: row.source, id, name: row.categoryLabel || id };
  });
}

export function readerPageQuery(request: ReaderPageRequest) {
  const sources = [...new Set(request.sources)].filter(
    (source) => request.source === 'all' || source === request.source
  );
  if (!sources.length) return null;
  const params: Record<string, string | number> = { $kind: request.collection };
  let select = 'SELECT value, time, ordinal, key FROM reader_records WHERE kind = $kind';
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
  if (request.collection !== 'followedUsers' && request.category !== 'all') {
    params.$category = request.category;
    branches = [
      `${select} AND categoryKey = $category`,
      `${select} AND categoryLabel = $category AND categoryKey <> $category`
    ];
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
  const statement = readerPageQuery(request);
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
    records: validateStoredReaderRecords(request.collection, records, counterparts),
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

// One transaction owns both record changes and their byte/count deltas.
export class ReaderTransaction {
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

  static async initialize(sql: ReaderSql, settings: ReaderSettings) {
    const empty = { ...createEmptyReaderData(), settings };
    await sql.runAsync(
      'INSERT INTO reader_meta(id,status,settings,bytes,nextOrdinal) VALUES(1,?,?,?,1)',
      'cleanup_pending',
      JSON.stringify(settings),
      utf8ByteLength(JSON.stringify(empty))
    );
    for (const kind of readerCollections)
      await sql.runAsync('INSERT INTO reader_counts(kind,records,deleted) VALUES(?,0,0)', kind);
    return ReaderTransaction.open(sql);
  }

  private mark(kind: ReaderCollection, key: string, present: boolean) {
    this.changed.add(kind);
    this.membership.set(`${kind}/${key}`, { collection: kind, key, present });
  }

  // Updating a topic can use both summaries. Only the target collection can lose a deletion marker.
  private async readForWrite(key: string, target: ReaderCollection | 'topic-summary') {
    const records = target === 'followedUsers' ? "kind = 'followedUsers'" : topicCollectionRows;
    const restore = target !== 'topic-summary';
    const marker = restore
      ? "UNION ALL SELECT 'deleted', key, value, ordinal, bytes FROM reader_deleted WHERE kind = ? AND key = ?"
      : '';
    type Kind = ReaderCollection | 'deleted';
    const rows = await this.sql.getAllAsync<PriorRow & { kind: Kind }>(
      `SELECT kind, key, value, ordinal, bytes FROM reader_records WHERE ${records} AND key = ? ${marker}`,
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
    const bytes = readerRowBytes(key, json);
    this.accountWrite(kind, 'records', bytes, old?.bytes);
    const ordinal = old?.ordinal ?? this.meta.nextOrdinal++;
    await this.sql.runAsync(upsertRecord, kind, key, json, ...readerRecordIndex(value), ordinal, bytes);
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
      await this.sql.runAsync('DELETE FROM reader_records WHERE kind = ?', kind);
      return;
    }
    await this.deleteKeys(kind, column, rows);
  }

  private async deleteKeys(kind: ReaderCollection, column: keyof SnapshotRows, rows: { key: string }[]) {
    for (const batch of readerBatches(rows, maxReaderParameters - 1)) {
      const keys = batch.map((row) => row.key);
      await this.sql.runAsync(
        `DELETE FROM reader_${column} WHERE kind = ? AND key IN (${keys.map(() => '?').join(',')})`,
        [kind, ...keys]
      );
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
    await this.removeRows(kind, rows, clear ? 'all-records' : 'records');
    const json = JSON.stringify(at);
    const time = Date.parse(at);
    let appended = 0;
    const width = insertColumns.deleted.length;
    for (const batch of readerBatches(rows, Math.floor(maxReaderParameters / width))) {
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
        await this.sql.runAsync(readerInsertSql('deleted', params.length / width, 'keep-order'), params);
      }
    }
    await this.trim(kind, 'deleted', MAX_DELETED_RECORDS);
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

  async apply(command: ReaderCommand) {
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
      case 'favorite':
      case 'follow': {
        const kind = command.type === 'favorite' ? 'favorites' : 'followedUsers';
        const key = command.type === 'favorite' ? topicKey(command.topic) : userKey(command.user);
        if (!command.enabled)
          return this.deleteRecords({ type: 'delete', collection: kind, keys: [key], at: command.at });
        const prior = await this.readForWrite(key, kind);
        if (!prior[kind]) {
          if (command.type === 'favorite') {
            const previous: TopicRecord | undefined = prior.history ? JSON.parse(prior.history.value) : undefined;
            const topic = topicSummaryForStorage(command.topic, previous?.topic);
            await this.put(kind, key, { topic, savedAt: command.at });
          } else {
            await this.put(kind, key, { user: userSummary(command.user), followedAt: command.at });
          }
        }
        if (prior.deleted) await this.removeRows(kind, [prior.deleted], 'deleted');
      }
    }
  }

  setSettings(settings: ReaderSettings) {
    const json = JSON.stringify(settings);
    if (json === this.meta.settings) return;
    this.meta.bytes += utf8ByteLength(json) - utf8ByteLength(this.meta.settings);
    this.meta.settings = json;
    this.change.settings = settings;
  }

  async seed(snapshot: ReaderData) {
    if (readerCollections.some((kind) => this.counts[kind].records || this.counts[kind].deleted)) {
      throw new Error('拒绝覆盖已存在的迁移资料。');
    }
    await this.writeSnapshot(snapshot, { records: [], deleted: [] });
  }

  // The isolated device fixtures restore a complete snapshot and its order.
  async replaceBackupSnapshot(snapshot: ReaderData) {
    await this.sql.execAsync('DELETE FROM reader_records; DELETE FROM reader_deleted;');
    this.meta.nextOrdinal = 1;
    await this.writeSnapshot(snapshot, { records: [], deleted: [] });
  }

  async writeSnapshot(snapshot: ReaderData, stored: SnapshotRows) {
    this.setSettings(snapshot.settings);
    let bytes = readerBytesWithoutSettings + utf8ByteLength(this.meta.settings);
    for (const kind of readerCollections) {
      for (const column of ['records', 'deleted'] as const) {
        bytes += await this.writeSnapshotCollection(kind, column, snapshot, stored);
      }
    }
    this.meta.bytes = bytes;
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
      if (old?.ordinal === ordinal && old.value === json) {
        unchanged += `${JSON.stringify(key)}:${json}`;
        if (unchanged.length >= 32 * 1024) {
          collectionBytes += utf8ByteLength(unchanged);
          unchanged = '';
        }
      } else {
        const bytes = readerRowBytes(key, json);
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
        await this.sql.runAsync(readerInsertSql(column, batchSize, conflict), params);
        params = [];
      }
    }
    if (this.counts[kind][column] !== keys.length) {
      this.counts[kind][column] = keys.length;
      this.dirtyCounts.add(kind);
    }
    return collectionBytes + (unchanged ? utf8ByteLength(unchanged) : 0);
  }

  async finish(previousBytes = this.original.bytes) {
    if (this.meta.bytes > Math.max(MAX_BACKUP_JSON_BYTES, previousBytes)) {
      throw new Error('本机资料超过备份容量，请减少历史记录后重试。');
    }
    const { bytes, nextOrdinal } = this.meta;
    const settings = this.meta.settings === this.original.settings ? null : this.meta.settings;
    if (settings !== null || bytes !== this.original.bytes || nextOrdinal !== this.original.nextOrdinal) {
      await this.sql.runAsync(
        'UPDATE reader_meta SET settings=COALESCE(?,settings),bytes=?,nextOrdinal=? WHERE id=1',
        settings,
        bytes,
        nextOrdinal
      );
    }
    for (const kind of this.dirtyCounts) {
      await this.sql.runAsync(
        'UPDATE reader_counts SET records=?,deleted=? WHERE kind=?',
        this.counts[kind].records,
        this.counts[kind].deleted,
        kind
      );
    }
    this.change.changed = [...this.changed];
    this.change.membership = [...this.membership.values()];
    for (const kind of this.changed) this.change.counts[kind] = this.counts[kind].records;
    return this.change;
  }
}
