import type { SQLiteDatabase } from 'expo-sqlite';
import { isRecord } from '@/domain/forum/html';
import type { Category } from '@/domain/forum/models';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import {
  createEmptyReaderData,
  MAX_DELETED_RECORDS,
  MAX_HISTORY_RECORDS,
  topicKey,
  topicSummary,
  userKey,
  userSummary,
  sanitizeReaderSettings,
  validateStoredReaderRecords,
  type ReaderData,
  type ReaderSettings,
  type TopicRecord,
  type FollowedUserRecord
} from '@/domain/reader/readerData';
import { MAX_BACKUP_JSON_BYTES, utf8ByteLength } from '@/domain/reader/readerBackup';
import {
  applyReaderSettings,
  createEmptyReaderState,
  readerCollections,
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
type SnapshotRow = Pick<RecordRow, 'kind' | 'key' | 'value' | 'ordinal'>;
type SnapshotRows = { records: SnapshotRow[]; deleted: SnapshotRow[] };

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
PRAGMA user_version = 1;
`;

export async function readReaderMeta(sql: ReaderSql) {
  return sql.getFirstAsync<ReaderMeta>('SELECT status, settings, bytes, nextOrdinal FROM reader_meta WHERE id = 1');
}

export function parseStoredReaderSettings(json: string) {
  const settings: unknown = JSON.parse(json);
  if (!isRecord(settings)) throw new Error('本机资料设置格式无效，未重置。');
  return sanitizeReaderSettings(settings);
}

export async function readReaderSnapshotWithRows(sql: ReaderSql) {
  const meta = await readReaderMeta(sql);
  if (!meta) throw new Error('本机资料尚未完成迁移。');
  const data = createEmptyReaderData();
  data.settings = parseStoredReaderSettings(meta.settings);
  const records = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_records ORDER BY ordinal'
  );
  for (const row of records) {
    (data[row.kind] as Record<string, StoredReaderRecord>)[row.key] = JSON.parse(row.value);
  }
  const deleted = await sql.getAllAsync<SnapshotRow>(
    'SELECT kind, key, value, ordinal FROM reader_deleted ORDER BY ordinal'
  );
  for (const row of deleted) {
    data.deletedRecords[row.kind][row.key] = JSON.parse(row.value);
  }
  return { data, rows: { records, deleted } };
}

export async function readReaderSnapshot(sql: ReaderSql): Promise<ReaderData> {
  return (await readReaderSnapshotWithRows(sql)).data;
}

export async function readReaderBootstrap(sql: ReaderSql): Promise<ReaderState> {
  const meta = await readReaderMeta(sql);
  if (!meta || !['ready', 'cleanup_pending'].includes(meta.status)) throw new Error('本机资料状态不完整，未重置。');
  const state = createEmptyReaderState();
  state.settings = parseStoredReaderSettings(meta.settings);
  const counts = await sql.getAllAsync<CountRow>('SELECT kind, records FROM reader_counts');
  if (
    counts.length !== readerCollections.length ||
    readerCollections.some((kind) => !counts.some((row) => row.kind === kind))
  ) {
    throw new Error('本机资料计数不完整，未重置。');
  }
  for (const row of counts) {
    state.counts[row.kind] = row.records;
  }
  // Payloads are deliberately absent from the normal startup query.
  const actual = { favorites: 0, history: 0, followedUsers: 0 };
  for (const row of await sql.getAllAsync<{ kind: ReaderCollection; key: string }>(
    'SELECT kind, key FROM reader_records'
  )) {
    if (!readerCollections.includes(row.kind)) throw new Error('本机资料集合无法识别，未重置。');
    (state[row.kind] as Record<string, unknown>)[row.key] = true;
    actual[row.kind]++;
  }
  if (readerCollections.some((kind) => actual[kind] !== state.counts[kind]))
    throw new Error('本机资料数量核对失败，未重置。');
  return state;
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
  const rows = await sql.getAllAsync<{
    source: Category['source'];
    categoryKey: string;
    categoryLabel: string;
  }>(
    `SELECT source, categoryKey, MAX(categoryLabel) AS categoryLabel FROM reader_records
    WHERE kind = ? AND source IN (${request.sources.map(() => '?').join(',')}) AND categoryKey <> (source || ':')
    GROUP BY source, categoryKey ORDER BY source, categoryKey`,
    [request.collection, ...request.sources]
  );
  return rows.map((row) => {
    const id = row.categoryKey.slice(row.source.length + 1);
    return { source: row.source, id, name: row.categoryLabel || id };
  });
}

export async function readReaderPage(sql: ReaderSql, request: ReaderPageRequest): Promise<ReaderPage> {
  if (!request.sources.length) return { records: [] };
  const allSources = sourceValues.every((source) => request.sources.includes(source));
  const where = ['kind = ?'];
  const params: (string | number)[] = [request.collection];
  if (!allSources) {
    where.push(`source IN (${request.sources.map(() => '?').join(',')})`);
    params.push(...request.sources);
  }
  if (request.source !== 'all') {
    where.push('source = ?');
    params.push(request.source);
  }
  if (request.collection !== 'followedUsers' && request.category !== 'all') {
    where.push('(categoryKey = ? OR categoryLabel = ?)');
    params.push(request.category, request.category);
  }
  const select = `SELECT value, time, ordinal, key FROM reader_records WHERE ${where.join(' AND ')}`;
  // Disjoint ranges let SQLite seek both branches in the existing order index.
  const query = request.after ? `${select} AND time = ? AND ordinal > ? UNION ALL ${select} AND time < ?` : select;
  const rows = await sql.getAllAsync<Pick<RecordRow, 'value' | 'time' | 'ordinal' | 'key'>>(
    `${query} ORDER BY time DESC, ordinal ASC LIMIT 51`,
    request.after ? [...params, request.after.time, request.after.ordinal, ...params, request.after.time] : params
  );
  const page = rows.slice(0, 50);
  const last = page[page.length - 1];
  return {
    records: validateStoredReaderRecords(
      request.collection,
      Object.fromEntries(page.map((row) => [row.key, JSON.parse(row.value)]))
    ),
    ...(rows.length > 50 && last ? { next: { time: last.time, ordinal: last.ordinal } } : {})
  };
}

// One transaction owns both record changes and their byte/count deltas.
export class ReaderTransaction {
  readonly change: ReaderChange = { membership: [], counts: {}, changed: [] };
  private readonly changed = new Set<ReaderCollection>();
  private readonly membership = new Map<string, ReaderChange['membership'][number]>();
  private readonly dirtyCounts = new Set<ReaderCollection>();
  private readonly original: ReaderMeta;
  private constructor(
    private sql: ReaderSql,
    private meta: ReaderMeta,
    private counts: Record<ReaderCollection, CountRow>
  ) {
    this.original = { ...meta };
  }

  static async open(sql: ReaderSql) {
    const meta = await readReaderMeta(sql);
    if (!meta) throw new Error('本机资料尚未完成迁移。');
    const rows = await sql.getAllAsync<CountRow>('SELECT kind, records, deleted FROM reader_counts');
    return new ReaderTransaction(
      sql,
      meta,
      Object.fromEntries(rows.map((row) => [row.kind, row])) as Record<ReaderCollection, CountRow>
    );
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

  private async row(kind: ReaderCollection, key: string, deleted = false) {
    return this.sql.getFirstAsync<RecordRow>(
      `SELECT * FROM ${deleted ? 'reader_deleted' : 'reader_records'} WHERE kind = ? AND key = ?`,
      kind,
      key
    );
  }

  private async put(
    kind: ReaderCollection,
    key: string,
    value: StoredReaderRecord | string,
    old: RecordRow | null,
    deleted = false
  ) {
    const json = JSON.stringify(value);
    if (old?.value === json) return;
    const bytes = utf8ByteLength(JSON.stringify(key)) + 1 + utf8ByteLength(json);
    const column = deleted ? 'deleted' : 'records';
    this.meta.bytes += bytes - (old?.bytes || 0) + (!old && this.counts[kind][column] > 0 ? 1 : 0);
    if (!old) {
      this.counts[kind][column]++;
      this.dirtyCounts.add(kind);
    }
    const ordinal = old?.ordinal ?? this.meta.nextOrdinal++;
    if (deleted) {
      await this.sql.runAsync(
        `INSERT INTO reader_deleted(kind,key,value,time,ordinal,bytes) VALUES(?,?,?,?,?,?)
        ON CONFLICT(kind,key) DO UPDATE SET value=excluded.value,time=excluded.time,bytes=excluded.bytes`,
        kind,
        key,
        json,
        Date.parse(value as string),
        ordinal,
        bytes
      );
    } else {
      const record = value as StoredReaderRecord;
      const item = 'topic' in record ? record.topic : record.user;
      const time = Date.parse('savedAt' in record ? record.savedAt : record.followedAt);
      const category = 'topic' in record ? record.topic.categoryId || record.topic.category || '' : '';
      const label = 'topic' in record ? record.topic.category || '' : '';
      await this.sql.runAsync(
        `INSERT INTO reader_records(kind,key,value,source,categoryKey,categoryLabel,time,ordinal,bytes)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET
        value=excluded.value,source=excluded.source,categoryKey=excluded.categoryKey,categoryLabel=excluded.categoryLabel,time=excluded.time,bytes=excluded.bytes`,
        kind,
        key,
        json,
        item.source,
        `${item.source}:${category}`,
        label,
        time,
        ordinal,
        bytes
      );
      this.mark(kind, key, true);
    }
  }

  private async remove(kind: ReaderCollection, key: string, deleted = false) {
    const row = await this.row(kind, key, deleted);
    if (!row) return false;
    await this.removeRows(kind, [row], deleted);
    return true;
  }

  private async removeRows(kind: ReaderCollection, rows: Pick<RecordRow, 'key' | 'bytes'>[], deleted = false) {
    const column = deleted ? 'deleted' : 'records';
    for (let offset = 0; offset < rows.length; offset += 50) {
      const batch = rows.slice(offset, offset + 50);
      for (const row of batch) {
        this.meta.bytes -= row.bytes + (this.counts[kind][column] > 1 ? 1 : 0);
        this.counts[kind][column]--;
        if (!deleted) this.mark(kind, row.key, false);
      }
      this.dirtyCounts.add(kind);
      await this.sql.runAsync(
        `DELETE FROM ${deleted ? 'reader_deleted' : 'reader_records'} WHERE kind = ? AND key IN (${batch.map(() => '?').join(',')})`,
        [kind, ...batch.map((row) => row.key)]
      );
    }
  }

  private async trim(kind: ReaderCollection, limit: number, deleted = false) {
    const excess = this.counts[kind][deleted ? 'deleted' : 'records'] - limit;
    if (excess <= 0) return;
    const rows = await this.sql.getAllAsync<Pick<RecordRow, 'key' | 'bytes'>>(
      `SELECT key, bytes FROM ${deleted ? 'reader_deleted' : 'reader_records'} WHERE kind = ? ORDER BY time ASC, ordinal DESC LIMIT ?`,
      kind,
      excess
    );
    await this.removeRows(kind, rows, deleted);
  }

  private async deleteRecords(kind: ReaderCollection, keys: string[], at: string) {
    let removed = false;
    const json = JSON.stringify(at);
    for (let offset = 0; offset < keys.length; offset += 50) {
      const batch = keys.slice(offset, offset + 50);
      const placeholders = batch.map(() => '?').join(',');
      const records = await this.sql.getAllAsync<Pick<RecordRow, 'key' | 'bytes'>>(
        `SELECT key, bytes FROM reader_records WHERE kind = ? AND key IN (${placeholders})`,
        [kind, ...batch]
      );
      if (!records.length) continue;
      const byKey = new Map(records.map((row) => [row.key, row]));
      // Keep command order: tied deletion times retain the original ordinal window.
      const rows = batch.flatMap((key) => (byKey.has(key) ? [byKey.get(key)!] : []));
      const oldDeleted = new Map(
        (
          await this.sql.getAllAsync<RecordRow>(
            `SELECT key, value, ordinal, bytes FROM reader_deleted WHERE kind = ? AND key IN (${placeholders})`,
            [kind, ...batch]
          )
        ).map((row) => [row.key, row])
      );
      await this.removeRows(kind, rows);
      removed = true;
      const params: (string | number)[] = [];
      for (const row of rows) {
        const old = oldDeleted.get(row.key);
        if (old?.value === json) continue;
        const bytes = utf8ByteLength(JSON.stringify(row.key)) + 1 + utf8ByteLength(json);
        this.meta.bytes += bytes - (old?.bytes || 0) + (!old && this.counts[kind].deleted > 0 ? 1 : 0);
        if (!old) this.counts[kind].deleted++;
        params.push(kind, row.key, json, Date.parse(at), old?.ordinal ?? this.meta.nextOrdinal++, bytes);
      }
      if (params.length) {
        await this.sql.runAsync(
          `INSERT INTO reader_deleted(kind,key,value,time,ordinal,bytes) VALUES ${Array.from({ length: params.length / 6 }, () => '(?,?,?,?,?,?)').join(',')}
          ON CONFLICT(kind,key) DO UPDATE SET value=excluded.value,time=excluded.time,bytes=excluded.bytes`,
          params
        );
      }
    }
    if (removed) await this.trim(kind, MAX_DELETED_RECORDS, true);
  }

  async apply(command: ReaderCommand) {
    if (command.type === 'topic-summary') {
      if (command.topic.isSummaryPlaceholder) return;
      const topic = topicSummary(command.topic);
      for (const kind of ['history', 'favorites'] as const) {
        const existing = await this.row(kind, topicKey(topic));
        if (existing) await this.put(kind, topicKey(topic), { ...JSON.parse(existing.value), topic }, existing);
      }
      return;
    }
    if (command.type === 'settings') {
      this.setSettings(applyReaderSettings(parseStoredReaderSettings(this.meta.settings), command.patch));
      return;
    }
    if (command.type === 'visit') {
      const topic = topicSummary(command.topic);
      const key = topicKey(topic);
      const existing = await this.row('history', key);
      const previous: TopicRecord | undefined = existing ? JSON.parse(existing.value) : undefined;
      const favorite = await this.row('favorites', key);
      const savedFavorite: TopicRecord | undefined = favorite ? JSON.parse(favorite.value) : undefined;
      const previousTopic = previous?.topic;
      const knownTopic =
        previousTopic && !previousTopic.isSummaryPlaceholder ? previousTopic : (savedFavorite?.topic ?? previousTopic);
      const visitTopic = topic.isSummaryPlaceholder ? (knownTopic ?? topic) : topic;
      const limit = Math.max(MAX_HISTORY_RECORDS, this.counts.history.records);
      await this.put(
        'history',
        key,
        {
          ...previous,
          topic: visitTopic,
          savedAt: command.at,
          visitCount: (previous?.visitCount || 0) + 1
        },
        existing
      );
      await this.remove('history', key, true);
      if (favorite && savedFavorite && !topic.isSummaryPlaceholder)
        await this.put('favorites', key, { ...savedFavorite, topic }, favorite);
      await this.trim('history', limit);
      return;
    }
    if (command.type === 'favorite' || command.type === 'follow') {
      const kind = command.type === 'favorite' ? 'favorites' : 'followedUsers';
      const record: StoredReaderRecord =
        command.type === 'favorite'
          ? { topic: topicSummary(command.topic), savedAt: command.at }
          : { user: userSummary(command.user), followedAt: command.at };
      const key = 'topic' in record ? topicKey(record.topic) : userKey(record.user);
      const existing = await this.row(kind, key);
      if (command.enabled) {
        if (!existing) await this.put(kind, key, record, existing);
        await this.remove(kind, key, true);
      } else if (existing) {
        await this.removeRows(kind, [existing]);
        await this.put(kind, key, command.at, await this.row(kind, key, true), true);
        await this.trim(kind, MAX_DELETED_RECORDS, true);
      }
      return;
    }
    const kind = command.type === 'clear-history' ? 'history' : command.collection;
    const keys =
      command.type === 'clear-history'
        ? (await this.sql.getAllAsync<{ key: string }>('SELECT key FROM reader_records WHERE kind = ?', kind)).map(
            (row) => row.key
          )
        : [...new Set(command.keys)];
    await this.deleteRecords(kind, keys, command.at);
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
    for (const kind of readerCollections) {
      for (const column of ['records', 'deleted'] as const) {
        await this.writeSnapshotCollection(kind, column, snapshot, stored);
      }
    }
    this.meta.bytes = utf8ByteLength(JSON.stringify(snapshot));
  }

  private async writeSnapshotCollection(
    kind: ReaderCollection,
    column: keyof SnapshotRows,
    snapshot: ReaderData,
    rows: SnapshotRows
  ) {
    const table = column === 'records' ? 'reader_records' : 'reader_deleted';
    const values = column === 'records' ? snapshot[kind] : snapshot.deletedRecords[kind];
    const stored = rows[column].filter((row) => row.kind === kind);
    const removed = stored.filter((row) => !Object.hasOwn(values, row.key));
    for (let offset = 0; offset < removed.length; offset += 50) {
      const keys = removed.slice(offset, offset + 50).map((row) => row.key);
      await this.sql.runAsync(`DELETE FROM ${table} WHERE kind = ? AND key IN (${keys.map(() => '?').join(',')})`, [
        kind,
        ...keys
      ]);
    }

    const prior = new Map(stored.map((row) => [row.key, row]));
    const entries = Object.entries(values);
    // Allocate appended rows after every existing ordinal. Walking back from that bound
    // keeps stable rows in place and permits a new first row just before its old neighbour.
    let suffix = entries.length;
    while (suffix > 0 && !prior.has(entries[suffix - 1]![0])) suffix--;
    this.meta.nextOrdinal += entries.length - suffix;
    let upperBound = this.meta.nextOrdinal;
    const ordinals = new Array<number>(entries.length);
    for (let index = entries.length - 1; index >= 0; index--) {
      upperBound = Math.min(upperBound - 1, prior.get(entries[index]![0])?.ordinal ?? Infinity);
      ordinals[index] = upperBound;
    }
    const columns =
      column === 'records'
        ? ['value', 'source', 'categoryKey', 'categoryLabel', 'time', 'ordinal', 'bytes']
        : ['value', 'time', 'ordinal', 'bytes'];
    const placeholders = `(${['kind', 'key', ...columns].map(() => '?').join(',')})`;
    const update = stored.length
      ? ` ON CONFLICT(kind,key) DO UPDATE SET ${columns.map((name) => `${name}=excluded.${name}`).join(',')}`
      : '';
    let params: (string | number)[] = [];
    for (let index = 0; index < entries.length; index++) {
      const [key, value] = entries[index]!;
      const old = prior.get(key);
      const ordinal = ordinals[index]!;
      const json = JSON.stringify(value);
      if (old?.ordinal !== ordinal || old.value !== json) {
        const bytes = utf8ByteLength(JSON.stringify(key)) + 1 + utf8ByteLength(json);
        params.push(kind, key, json);
        if (typeof value === 'string') {
          params.push(Date.parse(value), ordinal, bytes);
        } else {
          const item = 'topic' in value ? value.topic : value.user;
          const category = 'topic' in value ? value.topic.categoryId || value.topic.category || '' : '';
          const label = 'topic' in value ? value.topic.category || '' : '';
          params.push(
            item.source,
            `${item.source}:${category}`,
            label,
            Date.parse('savedAt' in value ? value.savedAt : value.followedAt),
            ordinal,
            bytes
          );
        }
      }
      const batchSize = params.length / (columns.length + 2);
      if (batchSize === 50 || (index === entries.length - 1 && batchSize)) {
        await this.sql.runAsync(
          `INSERT INTO ${table}(kind,key,${columns.join(',')}) VALUES ${Array<string>(batchSize).fill(placeholders).join(',')}${update}`,
          params
        );
        params = [];
      }
    }
    if (this.counts[kind][column] !== entries.length) {
      this.counts[kind][column] = entries.length;
      this.dirtyCounts.add(kind);
    }
  }

  async finish(previousBytes = this.original.bytes) {
    if (this.meta.bytes > Math.max(MAX_BACKUP_JSON_BYTES, previousBytes)) {
      throw new Error('本机资料超过备份容量，请减少历史记录后重试。');
    }
    if (JSON.stringify(this.meta) !== JSON.stringify(this.original)) {
      await this.sql.runAsync(
        'UPDATE reader_meta SET settings=?,bytes=?,nextOrdinal=? WHERE id=1',
        this.meta.settings,
        this.meta.bytes,
        this.meta.nextOrdinal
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
