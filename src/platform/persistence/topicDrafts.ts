import {
  createSqliteExecutor,
  requireSqliteTables,
  SQLITE_PRAGMAS,
  sqliteUserVersion
} from '@/platform/storage/sqliteExecutor';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import {
  topicDraftSourceSchema,
  editableTopicFieldsSchema,
  normalizedTopicEditInputSchema,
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
import {
  draftDisposition,
  isCompletedSubmission,
  isUnresolvedSubmission,
  sameTopicSubmission
} from '@/domain/forum/topicDraftState';

const targetTables = ['topic_drafts', 'topic_submission_attempts', 'discarded_topic_drafts'] as const;
const preferencesSchema = 'CREATE TABLE topic_creation_preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL);';
const schema = (fromVersion: 0 | 1) => `
CREATE TABLE topic_drafts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target));
CREATE TABLE discarded_topic_drafts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, draft_id TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target, draft_id));
CREATE TABLE topic_submission_attempts (source TEXT NOT NULL, identity_key TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(source, identity_key, target));
${fromVersion === 0 ? preferencesSchema : ''}
PRAGMA user_version = 2;
`;
const { enqueue, transaction, retainConnection } = createSqliteExecutor(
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
    await db.execAsync(SQLITE_PRAGMAS);
    await transaction(db, true, async () => {
      const version = await sqliteUserVersion(db);
      if (!version) await db.execAsync(schema(0));
      else if (version === 1) {
        for (const table of targetTables) await db.execAsync(`ALTER TABLE ${table} RENAME TO ${table}_v1`);
        await db.execAsync(schema(1));
        for (const table of targetTables) {
          const column = table === 'discarded_topic_drafts' ? 'draft_id' : 'payload';
          await db.execAsync(
            `INSERT INTO ${table} SELECT source, identity_key, 'create', ${column} FROM ${table}_v1; DROP TABLE ${table}_v1;`
          );
        }
      } else if (version !== 2) throw new Error('草稿数据库版本无法识别，未修改原记录。');
      await requireSqliteTables(
        db,
        [...targetTables, 'topic_creation_preferences'],
        '草稿数据库不完整，未清理原记录。'
      );
    });
    return db;
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}

const database = retainConnection(connect);

function draftTransaction<T>(write: boolean, operation: (db: SQLiteDatabase) => Promise<T>) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, write, () => operation(db));
  });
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

function recordReader<T>(
  table: 'topic_drafts' | 'topic_submission_attempts',
  decode: (payload: string, source: TopicCreationSource, identityKey: string, target: string) => T
) {
  return async (
    db: SQLiteDatabase,
    source: TopicCreationSource,
    identityKey: string,
    target = 'create',
    validated?: { json: string; value: T }
  ) => {
    account(source, identityKey);
    topicDraftTargetSchema.parse(target);
    const row = await db.getFirstAsync<{ payload: string }>(
      `SELECT payload FROM ${table} WHERE source=? AND identity_key=? AND target=?`,
      source,
      identityKey,
      target
    );
    if (!row) return null;
    return validated && validated.json === row.payload
      ? validated.value
      : decode(row.payload, source, identityKey, target);
  };
}

const readDraft = recordReader('topic_drafts', decodeStoredDraft);
// The v2 on-disk continuation grant never travels with an editor's submission.
type StoredAttempt = TopicSubmissionAttempt & { canResumeRemovedDraft?: true };
const readStoredAttempt = recordReader<StoredAttempt>(
  'topic_submission_attempts',
  (payload, source, identityKey, target) => {
    try {
      const value = topicSubmissionAttemptSchema.parse(JSON.parse(payload));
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
);

function updateAttempt(db: SQLiteDatabase, attempt: StoredAttempt) {
  return db.runAsync(
    'UPDATE topic_submission_attempts SET payload=? WHERE source=? AND identity_key=? AND target=?',
    JSON.stringify(attempt),
    attempt.source,
    attempt.identityKey,
    attempt.target || 'create'
  );
}

async function closeRevision(db: SQLiteDatabase, draft: TopicDraft) {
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
  return enqueue(async () => readDraft(await database(), source, identityKey, target));
}

// The site picker only needs the edit time. Hydration validates the selected document separately.
export function readCreationDraftTime(source: TopicCreationSource, identityKey: string) {
  return enqueue(async () => {
    account(source, identityKey);
    const db = await database();
    const row = await db.getFirstAsync<{ updatedAt: number }>(
      `SELECT json_extract(payload, '$.updatedAt') AS updatedAt FROM topic_drafts
       WHERE source=? AND identity_key=? AND target='create'
         AND json_extract(payload, '$.source')=source AND json_extract(payload, '$.identityKey')=identity_key
         AND json_extract(payload, '$.edit') IS NULL AND json_extract(payload, '$.revision')>0`,
      source,
      identityKey
    );
    return row && Number.isSafeInteger(row.updatedAt) && row.updatedAt >= 0 ? row.updatedAt : null;
  });
}

function publicAttempt(stored: StoredAttempt): TopicSubmissionAttempt {
  const { canResumeRemovedDraft: _grant, ...attempt } = stored;
  return attempt;
}

async function readCurrentAttempt(
  db: SQLiteDatabase,
  source: TopicCreationSource,
  identityKey: string,
  target: string
) {
  const stored = await readStoredAttempt(db, source, identityKey, target);
  if (!stored) return null;
  const attempt = publicAttempt(stored);
  if (attempt.status !== 'sending' || activeAttempts.has(attemptKey(attempt))) return attempt;
  return topicSubmissionWithReceipt(attempt, {
    status: 'unknown',
    message: '上次发布结果尚未确认，请先到原站核实。'
  });
}

export function readTopicDraftAndAttempt(source: TopicCreationSource, identityKey: string, target: string) {
  return draftTransaction(false, async (db) => {
    const stored = await readDraft(db, source, identityKey, target);
    const attempt = await readCurrentAttempt(db, source, identityKey, target);
    return { stored, attempt };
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
  return draftTransaction(true, async (db) => {
    const target = topicDraftTarget(saved);
    const json = JSON.stringify(saved);
    const previous = await readDraft(db, saved.source, saved.identityKey, target, { json, value: saved });
    const discarded = await db.getFirstAsync(
      'SELECT draft_id FROM discarded_topic_drafts WHERE source=? AND identity_key=? AND target=? AND draft_id=?',
      saved.source,
      saved.identityKey,
      target,
      saved.id
    );
    if (previous) {
      if (discarded || previous.id !== saved.id || previous.revision > saved.revision) return false;
      if (previous.revision === saved.revision) return previous === saved || JSON.stringify(previous) === json;
      if (previous.revision !== expectedRevision) return false;
    } else {
      // A closed id is final unless this exact submission left the next revision to its editor.
      const receipt = await readStoredAttempt(db, saved.source, saved.identityKey, target);
      if (discarded) {
        if (
          !receipt?.canResumeRemovedDraft ||
          receipt.id !== completedSubmissionId ||
          receipt.revision !== expectedRevision ||
          draftDisposition(saved, receipt) !== 'continue'
        )
          return false;
        await db.runAsync(
          'DELETE FROM discarded_topic_drafts WHERE source=? AND identity_key=? AND target=? AND draft_id=?',
          saved.source,
          saved.identityKey,
          target,
          saved.id
        );
      } else if (expectedRevision !== null) return false;
      // Either a new draft or the continuation claims the empty target exactly once.
      if (receipt?.canResumeRemovedDraft) await updateAttempt(db, { ...receipt, canResumeRemovedDraft: undefined });
    }
    await db.runAsync(
      'INSERT INTO topic_drafts VALUES (?, ?, ?, ?) ON CONFLICT(source, identity_key, target) DO UPDATE SET payload=excluded.payload',
      saved.source,
      saved.identityKey,
      target,
      json
    );
    return true;
  });
}

export function discardTopicDraft(
  source: TopicCreationSource,
  identityKey: string,
  draftId: string,
  revision?: number,
  target = 'create'
) {
  return draftTransaction(true, async (db) => {
    const draft = await readDraft(db, source, identityKey, target);
    if (!draft || draft.id !== draftId || (revision !== undefined && revision !== draft.revision)) return false;
    await closeRevision(db, draft);
    return true;
  });
}

export function readTopicSubmissionAttempt(source: TopicCreationSource, identityKey: string, target = 'create') {
  return enqueue(async () => readCurrentAttempt(await database(), source, identityKey, target));
}

export function beginTopicSubmissionAttempt(attempt: TopicSubmissionAttempt) {
  const saved = topicSubmissionAttemptSchema.parse(attempt);
  account(saved.source, saved.identityKey);
  if (saved.status !== 'sending' || saved.result || saved.canResumeRemovedDraft)
    throw new Error('发布必须从待确认状态开始');
  return enqueue(async () => {
    const db = await database();
    await transaction(db, true, async () => {
      const previous = await readStoredAttempt(db, saved.source, saved.identityKey, saved.target || 'create');
      if (previous && (previous.id === saved.id || isUnresolvedSubmission(previous)))
        throw new Error('上次发布结果尚未确认，请先到原站核实，勿重复发送。');
      const draft = await readDraft(db, saved.source, saved.identityKey, saved.target || 'create');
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

export function settleTopicSubmissionAttempt(
  attempt: TopicSubmissionAttempt,
  result: CreateTopicResult | TopicEditResult
) {
  return enqueue(async () => {
    const savedResult: TopicSubmissionReceipt = topicSubmissionResultSchema.parse(result);
    if (savedResult.status === 'posted' && savedResult.topic && savedResult.topic.source !== attempt.source)
      throw new Error('发布结果来源不匹配，未清理草稿。');
    const db = await database();
    return transaction(db, true, async () => {
      const previous = await readStoredAttempt(db, attempt.source, attempt.identityKey, attempt.target || 'create');
      if (!previous || !sameTopicSubmission(previous, attempt)) return null;
      if (
        isCompletedSubmission(previous.status) ||
        (previous.status !== 'sending' && !isCompletedSubmission(savedResult.status))
      )
        return publicAttempt(previous);
      const updated: StoredAttempt = topicSubmissionWithReceipt(
        { ...previous, ...(attempt.normalizedFrom ? { normalizedFrom: attempt.normalizedFrom } : {}) },
        savedResult
      );
      const draft = isCompletedSubmission(updated.status)
        ? await readDraft(db, attempt.source, attempt.identityKey, attempt.target || 'create')
        : null;
      if (draft && draftDisposition(draft, updated) === 'consume') {
        await closeRevision(db, draft);
        updated.canResumeRemovedDraft = true;
      }
      await updateAttempt(db, updated);
      return publicAttempt(updated);
    });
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
  return draftTransaction(true, async (db) => {
    const attempt = await readStoredAttempt(db, source, identityKey, target);
    if (!attempt || attempt.id !== attemptId) return false;
    if (activeAttempts.has(attemptKey(attempt))) throw new Error('发布仍在进行中，请等待结果。');
    if (isCompletedSubmission(attempt.status)) return false;
    await db.runAsync(
      'DELETE FROM topic_submission_attempts WHERE source=? AND identity_key=? AND target=?',
      source,
      identityKey,
      target
    );
    return true;
  });
}

export function checkpointTopicEdit(
  attempt: TopicSubmissionAttempt,
  checkpoint: ({ submitted: Partial<TopicEditableFields> } | { confirmed: Partial<TopicEditableFields> }) & {
    normalizedFrom?: TopicSubmissionAttempt['normalizedFrom'];
  }
) {
  const schema = editableTopicFieldsSchema.partial();
  const fields =
    'submitted' in checkpoint
      ? { submitted: schema.parse(checkpoint.submitted) }
      : { confirmed: schema.parse(checkpoint.confirmed) };
  const normalizedFrom = normalizedTopicEditInputSchema.optional().parse(checkpoint.normalizedFrom);
  return draftTransaction(true, async (db) => {
    const current = await readStoredAttempt(db, attempt.source, attempt.identityKey, attempt.target);
    if (!current || !sameTopicSubmission(current, attempt) || current.status !== 'sending')
      throw new Error('保存记录已变化，请先核对原站');
    await updateAttempt(db, { ...current, ...fields, normalizedFrom });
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
