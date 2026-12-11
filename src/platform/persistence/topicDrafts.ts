import { createSqliteExecutor } from '@/platform/storage/sqliteExecutor';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import {
  topicDraftSourceSchema,
  editableTopicFieldsSchema,
  topicDraftTargetSchema,
  topicDraftSchema,
  topicSubmissionResultSchema,
  topicSubmissionAttemptSchema
} from '@/domain/forum/topicDraftSchema';
import {
  applyTopicEditReceipt,
  topicDraftTarget,
  topicSubmissionWithReceipt,
  type TopicSubmissionReceipt,
  type TopicEditResult,
  type TopicEditableFields,
  CreateTopicResult,
  TopicCreationSource,
  TopicDraft,
  TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';

const schema = `
CREATE TABLE topic_drafts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target));
CREATE TABLE discarded_topic_drafts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, draft_id TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target, draft_id));
CREATE TABLE topic_submission_attempts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target));
CREATE TABLE topic_creation_preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version = 2;
`;
type DraftConnection = { kind: 'cold' } | { kind: 'retained'; db: SQLiteDatabase };
let connection: DraftConnection = { kind: 'cold' };
const { enqueue, transaction, assertUsable } = createSqliteExecutor(
  '草稿事务状态不明，请重新启动后核对。',
  '草稿事务无法确认，未清理原记录。'
);
const activeAttempts = new Set<string>();
const attemptKey = (attempt: Pick<TopicSubmissionAttempt, 'source' | 'identityKey' | 'target' | 'id'>) =>
  `${attempt.source}\u0000${attempt.identityKey}\u0000${attempt.target || 'create'}\u0000${attempt.id}`;

function account(source: TopicCreationSource, identityKey: string) {
  topicDraftSourceSchema.parse(source);
  if (
    !identityKey.startsWith(`${source}:`) ||
    identityKey === `${source}:anonymous` ||
    identityKey.slice(source.length + 1).trim() === '' ||
    identityKey.trim() !== identityKey
  )
    throw new Error('发帖账号身份不正确');
}

async function connect() {
  const db = await openDatabaseAsync('topic-drafts.db', { useNewConnection: true });
  try {
    await db.execAsync('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    await transaction(db, true, async () => {
      const version = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      if (!version?.user_version) await db.execAsync(schema);
      else if (version.user_version === 1) {
        for (const table of ['topic_drafts', 'topic_submission_attempts', 'discarded_topic_drafts'])
          await db.execAsync(`ALTER TABLE ${table} RENAME TO ${table}_v1`);
        await db.execAsync(
          schema.replace('CREATE TABLE topic_creation_preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);', '')
        );
        for (const table of ['topic_drafts', 'topic_submission_attempts', 'discarded_topic_drafts']) {
          const column = table === 'discarded_topic_drafts' ? 'draft_id' : 'payload';
          await db.execAsync(
            `INSERT INTO ${table} SELECT source, identity_key, 'create', ${column} FROM ${table}_v1; DROP TABLE ${table}_v1;`
          );
        }
      } else if (version.user_version !== 2) throw new Error('草稿数据库版本无法识别，未修改原记录。');
    });
    const tables = await db.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
    if (
      ['topic_drafts', 'discarded_topic_drafts', 'topic_submission_attempts', 'topic_creation_preferences'].some(
        (name) => !tables.some((table) => table.name === name)
      )
    )
      throw new Error('草稿数据库不完整，未清理原记录。');
    return db;
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}

async function database() {
  assertUsable();
  if (connection.kind === 'retained') return connection.db;
  // Public operations share the executor queue, so initialization cannot overlap.
  const db = await connect();
  connection = { kind: 'retained', db };
  return db;
}

function decodeStoredDraft(payload: string, source: TopicCreationSource, identityKey: string, target: string) {
  try {
    const draft = topicDraftSchema.parse(JSON.parse(payload));
    if (draft.source !== source || draft.identityKey !== identityKey || topicDraftTarget(draft) !== target)
      throw new Error('draft owner mismatch');
    return draft;
  } catch {
    throw new Error('本机发帖记录已损坏，已保留原记录并阻止发送。');
  }
}

function read(
  db: SQLiteDatabase,
  table: 'topic_drafts',
  source: TopicCreationSource,
  identityKey: string,
  target?: string
): Promise<TopicDraft | null>;
function read(
  db: SQLiteDatabase,
  table: 'topic_submission_attempts',
  source: TopicCreationSource,
  identityKey: string,
  target?: string
): Promise<TopicSubmissionAttempt | null>;
async function read(
  db: SQLiteDatabase,
  table: 'topic_drafts' | 'topic_submission_attempts',
  source: TopicCreationSource,
  identityKey: string,
  target = 'create'
): Promise<TopicDraft | TopicSubmissionAttempt | null> {
  account(source, identityKey);
  topicDraftTargetSchema.parse(target);
  const row = await db.getFirstAsync<{ payload: string }>(
    `SELECT payload FROM ${table} WHERE source=? AND identity_key=? AND target=?`,
    source,
    identityKey,
    target
  );
  if (!row) return null;
  if (table === 'topic_drafts') return decodeStoredDraft(row.payload, source, identityKey, target);
  try {
    const value = topicSubmissionAttemptSchema.parse(JSON.parse(row.payload));
    if (value.source !== source || value.identityKey !== identityKey || (value.target || 'create') !== target)
      throw new Error('attempt owner mismatch');
    if (value.status === 'sending') {
      if (value.result) throw new Error('status mismatch');
      return { ...value, status: 'sending', result: undefined };
    }
    if (!value.result || value.status !== value.result.status) throw new Error('status mismatch');
    return topicSubmissionWithReceipt(value, value.result);
  } catch {
    throw new Error('本机发帖记录已损坏，已保留原记录并阻止发送。');
  }
}

async function removeDraft(db: SQLiteDatabase, draft: TopicDraft) {
  await db.runAsync(
    'INSERT OR IGNORE INTO discarded_topic_drafts VALUES (?, ?, ?, ?)',
    draft.source,
    draft.identityKey,
    topicDraftTarget(draft),
    draft.id
  );
  await db.runAsync(
    'DELETE FROM topic_drafts WHERE source=? AND identity_key=? AND target=?',
    draft.source,
    draft.identityKey,
    topicDraftTarget(draft)
  );
}

export function loadTopicDraft(source: TopicCreationSource, identityKey: string, target = 'create') {
  return enqueue(async () => read(await database(), 'topic_drafts', source, identityKey, target));
}

async function readCurrentAttempt(
  db: SQLiteDatabase,
  source: TopicCreationSource,
  identityKey: string,
  target: string
) {
  const attempt = await read(db, 'topic_submission_attempts', source, identityKey, target);
  if (attempt?.status !== 'sending' || activeAttempts.has(attemptKey(attempt))) return attempt;
  return topicSubmissionWithReceipt(attempt, {
    status: 'unknown',
    message: '上次发布结果尚未确认，请先到原站核实。'
  });
}

export function readTopicDraftAndAttempt(source: TopicCreationSource, identityKey: string, target: string) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, false, async () => {
      const stored = await read(db, 'topic_drafts', source, identityKey, target);
      const attempt = await readCurrentAttempt(db, source, identityKey, target);
      return { stored, attempt };
    });
  });
}

export function loadTopicDraftAttachmentUris(source: TopicCreationSource, identityKey: string) {
  return enqueue(async () => {
    account(source, identityKey);
    const db = await database();
    const rows = await db.getAllAsync<{ target: string; payload: string }>(
      'SELECT target, payload FROM topic_drafts WHERE source=? AND identity_key=?',
      source,
      identityKey
    );
    const retained = new Set<string>();
    for (const row of rows) {
      const draft = decodeStoredDraft(row.payload, source, identityKey, row.target);
      for (const attachment of draft.attachments) retained.add(attachment.uri);
    }
    return retained;
  });
}

export function saveTopicDraft(
  draft: TopicDraft,
  expectedRevision: number | null = null,
  completedSubmissionId?: string
) {
  // Capture before entering the asynchronous queue; callers may keep editing their in-memory object.
  const saved = topicDraftSchema.parse(draft);
  account(saved.source, saved.identityKey);
  return enqueue(async () => {
    const db = await database();
    return transaction(db, true, async () => {
      const target = topicDraftTarget(saved);
      const previous = await read(db, 'topic_drafts', saved.source, saved.identityKey, target);
      const discarded = await db.getFirstAsync(
        'SELECT draft_id FROM discarded_topic_drafts WHERE source=? AND identity_key=? AND target=? AND draft_id=?',
        saved.source,
        saved.identityKey,
        target,
        saved.id
      );
      const receipt = !previous
        ? await read(db, 'topic_submission_attempts', saved.source, saved.identityKey, target)
        : null;
      if (discarded) {
        if (previous || !completedSubmissionId || expectedRevision === null || saved.revision <= expectedRevision)
          return false;
        if (
          !receipt ||
          !['saved', 'posted', 'enqueued'].includes(receipt.status) ||
          !receipt.canResumeRemovedDraft ||
          receipt.id !== completedSubmissionId ||
          receipt.draftId !== saved.id ||
          receipt.revision !== expectedRevision
        )
          return false;
        await db.runAsync(
          'DELETE FROM discarded_topic_drafts WHERE source=? AND identity_key=? AND target=? AND draft_id=?',
          saved.source,
          saved.identityKey,
          target,
          saved.id
        );
      } else {
        if (previous && (previous.id !== saved.id || previous.revision > saved.revision)) return false;
        if (previous?.revision === saved.revision) return JSON.stringify(previous) === JSON.stringify(saved);
        if ((previous?.revision ?? null) !== expectedRevision) return false;
      }
      // Once a writer claims the empty target, an old receipt cannot restore it after a later discard.
      if (receipt?.canResumeRemovedDraft)
        await db.runAsync(
          'UPDATE topic_submission_attempts SET payload=? WHERE source=? AND identity_key=? AND target=?',
          JSON.stringify({ ...receipt, canResumeRemovedDraft: undefined }),
          saved.source,
          saved.identityKey,
          target
        );
      await db.runAsync(
        'INSERT INTO topic_drafts VALUES (?, ?, ?, ?) ON CONFLICT(source, identity_key, target) DO UPDATE SET payload=excluded.payload',
        saved.source,
        saved.identityKey,
        target,
        JSON.stringify(saved)
      );
      return true;
    });
  });
}

export function discardTopicDraft(
  source: TopicCreationSource,
  identityKey: string,
  draftId: string,
  revision?: number,
  target = 'create'
) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, true, async () => {
      const draft = await read(db, 'topic_drafts', source, identityKey, target);
      if (!draft || draft.id !== draftId || (revision !== undefined && revision !== draft.revision)) return false;
      await removeDraft(db, draft);
      return true;
    });
  });
}

export function readTopicSubmissionAttempt(source: TopicCreationSource, identityKey: string, target = 'create') {
  return enqueue(async () => readCurrentAttempt(await database(), source, identityKey, target));
}

export function beginTopicSubmissionAttempt(attempt: TopicSubmissionAttempt) {
  const saved = topicSubmissionAttemptSchema.parse(attempt);
  account(saved.source, saved.identityKey);
  if (saved.status !== 'sending' || saved.result) throw new Error('发布必须从待确认状态开始');
  return enqueue(async () => {
    const db = await database();
    await transaction(db, true, async () => {
      const previous = await read(
        db,
        'topic_submission_attempts',
        saved.source,
        saved.identityKey,
        saved.target || 'create'
      );
      if (previous && (previous.id === saved.id || previous.status === 'sending' || previous.status === 'unknown'))
        throw new Error('上次发布结果尚未确认，请先到原站核实，勿重复发送。');
      const draft = await read(db, 'topic_drafts', saved.source, saved.identityKey, saved.target || 'create');
      if (!draft || draft.id !== saved.draftId || draft.revision !== saved.revision)
        throw new Error('草稿已变化或尚未保存，请重试。');
      if (previous && applyTopicEditReceipt(draft, previous) !== draft)
        throw new Error('另一页刚保存了修改，请重新核对当前草稿后再保存。');
      await db.runAsync(
        'INSERT INTO topic_submission_attempts VALUES (?, ?, ?, ?) ON CONFLICT(source, identity_key, target) DO UPDATE SET payload=excluded.payload',
        saved.source,
        saved.identityKey,
        saved.target || 'create',
        JSON.stringify(saved)
      );
    });
    activeAttempts.add(attemptKey(saved));
  });
}

function submissionCompleted(status: TopicSubmissionAttempt['status']) {
  return status === 'posted' || status === 'enqueued' || status === 'saved';
}

export function settleTopicSubmissionAttempt(
  attempt: TopicSubmissionAttempt,
  result: CreateTopicResult | TopicEditResult
) {
  return enqueue(async () => {
    const savedResult: TopicSubmissionReceipt = topicSubmissionResultSchema.parse(result);
    if (savedResult.status === 'posted' && savedResult.topic && savedResult.topic.source !== attempt.source)
      throw new Error('发布结果来源不匹配，未清理草稿。');
    const db = await database();
    const settled = await transaction(db, true, async () => {
      const previous = await read(
        db,
        'topic_submission_attempts',
        attempt.source,
        attempt.identityKey,
        attempt.target || 'create'
      );
      if (
        !previous ||
        previous.id !== attempt.id ||
        previous.draftId !== attempt.draftId ||
        previous.revision !== attempt.revision
      )
        return false;
      if (
        submissionCompleted(previous.status) ||
        (previous.status !== 'sending' && !submissionCompleted(savedResult.status))
      )
        return false;
      const updated = topicSubmissionWithReceipt(
        { ...previous, ...(attempt.normalizedFrom ? { normalizedFrom: attempt.normalizedFrom } : {}) },
        savedResult
      );
      if (submissionCompleted(savedResult.status)) {
        const draft = await read(db, 'topic_drafts', attempt.source, attempt.identityKey, attempt.target || 'create');
        if (
          draft?.id === attempt.draftId &&
          draft.revision === attempt.revision &&
          !draft.attachments.some(
            (file) => file.status === 'unknown' || (savedResult.status === 'saved' && file.status !== 'uploaded')
          )
        ) {
          await removeDraft(db, draft);
          updated.canResumeRemovedDraft = true;
        }
      }
      await db.runAsync(
        'UPDATE topic_submission_attempts SET payload=? WHERE source=? AND identity_key=? AND target=?',
        JSON.stringify(updated),
        attempt.source,
        attempt.identityKey,
        attempt.target || 'create'
      );
      return true;
    });
    return settled;
  }).finally(() => {
    // The remote operation has finished even if its receipt could not be committed.
    // Keep the durable sending record as an unknown result, but allow explicit reconciliation.
    activeAttempts.delete(attemptKey(attempt));
  });
}

export function acknowledgeTopicSubmissionAttempt(
  source: TopicCreationSource,
  identityKey: string,
  attemptId: string,
  target = 'create'
) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, true, async () => {
      const attempt = await read(db, 'topic_submission_attempts', source, identityKey, target);
      if (!attempt || attempt.id !== attemptId) return false;
      if (activeAttempts.has(attemptKey(attempt))) throw new Error('发布仍在进行中，请等待结果。');
      if (submissionCompleted(attempt.status)) return false;
      await db.runAsync(
        'DELETE FROM topic_submission_attempts WHERE source=? AND identity_key=? AND target=?',
        source,
        identityKey,
        target
      );
      return true;
    });
  });
}

export function checkpointTopicEdit(
  attempt: TopicSubmissionAttempt,
  confirmed: Partial<TopicEditableFields>,
  normalizedFrom?: Partial<TopicEditableFields>
) {
  const fields = editableTopicFieldsSchema.partial().parse(confirmed);
  return enqueue(async () => {
    const db = await database();
    await transaction(db, true, async () => {
      const current = await read(db, 'topic_submission_attempts', attempt.source, attempt.identityKey, attempt.target);
      if (!current || current.id !== attempt.id || current.status !== 'sending')
        throw new Error('保存记录已变化，请先核对原站');
      await db.runAsync(
        'UPDATE topic_submission_attempts SET payload=? WHERE source=? AND identity_key=? AND target=?',
        JSON.stringify({ ...current, confirmed: fields, normalizedFrom }),
        attempt.source,
        attempt.identityKey,
        attempt.target || 'create'
      );
    });
  });
}

export function readLastTopicCreationSource() {
  return enqueue(async () => {
    const db = await database();
    const row = await db.getFirstAsync<{ value: string }>(
      "SELECT value FROM topic_creation_preferences WHERE name='last-source'"
    );
    return row ? topicDraftSourceSchema.parse(row.value) : null;
  });
}

export function saveLastTopicCreationSource(source: TopicCreationSource) {
  topicDraftSourceSchema.parse(source);
  return enqueue(async () => {
    const db = await database();
    await db.runAsync(
      "INSERT INTO topic_creation_preferences VALUES ('last-source', ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
      source
    );
  });
}
