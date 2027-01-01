import AsyncStorage from '@react-native-async-storage/async-storage';
import { sessionSources } from '@/domain/forum/sourceCatalog';
import type { UserIdentity } from '@/domain/forum/models';
import { normalizeInitialAuthBaseline, type InitialAuthBaseline } from '@/domain/session/customLoginMachine';
import type { AccountSessionSnapshot, SessionSite } from '@/domain/session/siteSessionState';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { withAbortableTimeout } from '@/platform/network/request';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';

const STORAGE_KEY_PREFIX = 'account-session.v1.';
const MIGRATION_STORAGE_KEY = 'account-session.migration.v1';
const PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY = 'account-session.linuxdo-otp-pending.v1';
const STORAGE_WAIT_MS = 5_000;
export const PENDING_LINUXDO_OTP_AUTH_TTL_MS = 15 * 60 * 1000;
const operations = createKeyedSerialRunner<string>();
// A failed cancellation still revokes the attempt, including a callback already decrypting outside the queue.
// The next successful save replaces the only pending record and retires all earlier cancellations.
const failedOtpCancellations = new Set<string>();

export type PendingLinuxDoOtpAuth = {
  version: 1;
  attemptId: string;
  keyAlias: string;
  nonce: string;
  clientId: string;
  createdAt: number;
  initialBaseline: InitialAuthBaseline;
};

type StoredAccountIdentity = Pick<UserIdentity, 'avatar' | 'displayName' | 'id' | 'source' | 'url' | 'username'>;
type StoredAccountSessionV1 = (
  { version: 1; state: 'authenticated'; identity: StoredAccountIdentity } | { version: 1; state: 'anonymous' }
) & { handoffPending?: true; choiceRequired?: true; logoutPending?: true };

export class AccountSessionWritePendingError extends Error {
  constructor() {
    super('本机账号记录保存结果待确认');
  }
}

type AccountRead = 'restore' | 'before-write';

function readStoredAccountKey(key: string, purpose: AccountRead, signal?: AbortSignal) {
  return withAbortableTimeout(
    async (active) => {
      try {
        return await AsyncStorage.getItem(key);
      } catch (error) {
        if (purpose !== 'restore' || active.aborted) throw error;
        return AsyncStorage.getItem(key);
      }
    },
    { signal, timeoutMs: signal ? 0 : STORAGE_WAIT_MS }
  );
}

// The caller can stop waiting in any phase. Only a queued task or its read can be canceled.
// After setItem starts, the next operation on this site must wait for its actual settlement.
function runAccountSession<T>(
  site: SessionSite,
  task: (
    read: (purpose: AccountRead) => Promise<string | null>,
    save: (record: StoredAccountSessionV1) => Promise<void>
  ) => Promise<T>
) {
  const key = STORAGE_KEY_PREFIX + site;
  let writing = false;
  return withAbortableTimeout(
    (signal) =>
      operations.run(site, async () => {
        if (signal.aborted) throw new Error('本机账号操作已超时');
        return task(
          (purpose) => readStoredAccountKey(key, purpose, signal),
          (record) => {
            if (signal.aborted) throw new Error('本机账号操作已超时');
            writing = true;
            return AsyncStorage.setItem(key, JSON.stringify(record));
          }
        );
      }),
    {
      timeoutMs: STORAGE_WAIT_MS,
      timeoutError: () => (writing ? new AccountSessionWritePendingError() : new Error('本机账号记录读取超时'))
    }
  );
}

function normalizedString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanIdentity(value: unknown, site: SessionSite): StoredAccountIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const identity = value as Partial<StoredAccountIdentity>;
  const id = normalizedString(identity.id);
  const username = normalizedString(identity.username);
  const url = normalizedString(identity.url);
  if (identity.source !== site || !id || !username || !url) return null;
  const displayName = normalizedString(identity.displayName);
  const avatar = normalizedString(identity.avatar);
  return {
    source: site,
    id,
    username,
    url,
    ...(displayName ? { displayName } : {}),
    ...(avatar ? { avatar } : {})
  };
}

function snapshotFromStored(value: unknown, site: SessionSite): AccountSessionSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const stored = value as Partial<StoredAccountSessionV1>;
  if (stored.version !== 1) return null;
  const pending =
    stored.handoffPending === true
      ? { handoffPending: stored.choiceRequired === true ? ('choice' as const) : (true as const) }
      : {};
  if (stored.state === 'anonymous') {
    return {
      site,
      status: 'anonymous',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: stored.handoffPending ? 'unknown' : 'none',
      ...pending
    };
  }
  if (stored.state !== 'authenticated') return null;
  const identity = cleanIdentity(stored.identity, site);
  return identity
    ? {
        site,
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        // A later account change may have failed to persist, leaving this identity on disk.
        identityTrust: 'unknown',
        ...pending,
        ...(stored.logoutPending === true ? { logoutPending: true as const } : {}),
        currentUser: { ...identity }
      }
    : null;
}

function storedSession(identity?: StoredAccountIdentity, logoutPending?: true): StoredAccountSessionV1 {
  return identity
    ? { version: 1, state: 'authenticated', identity, logoutPending }
    : { version: 1, state: 'anonymous' };
}

function recordFromSnapshot(snapshot: AccountSessionSnapshot) {
  if (snapshot.identityTrust === 'none') return storedSession();
  if (snapshot.status !== 'logged-in' || snapshot.identityTrust !== 'confirmed') return;
  const identity = cleanIdentity(snapshot.currentUser, snapshot.site);
  if (identity) return storedSession(identity, snapshot.logoutPending);
}

export function loadAccountSessionSnapshot(site: SessionSite) {
  return runAccountSession(site, async (read) => {
    const trace = beginDiagnosticTrace('session', 'load', { source: site, store: 'account-session' });
    let parsing = false;
    try {
      const raw = await read('restore');
      parsing = true;
      const snapshot = raw ? snapshotFromStored(JSON.parse(raw), site) : null;
      finishDiagnosticTrace(trace, raw && !snapshot ? 'partial' : 'success', {
        source: site,
        state: snapshot ? 'restored' : raw ? 'invalid' : 'missing',
        isRecovery: !!snapshot?.handoffPending,
        ...(raw && !snapshot ? { reason: 'invalid_response' } : {})
      });
      return snapshot;
    } catch {
      finishDiagnosticTrace(trace, 'failure', {
        source: site,
        reason: parsing ? 'invalid_response' : 'storage_error',
        state: parsing ? 'fallback' : 'failed'
      });
      if (!parsing) throw new Error('本机账号记录读取失败。');
      return null;
    }
  });
}

function priorSession(raw: string | null, site: SessionSite) {
  try {
    return raw ? snapshotFromStored(JSON.parse(raw), site) : null;
  } catch {
    // Damaged records do not supply a trusted identity or prevent replacement.
    return null;
  }
}

export function markAccountSessionHandoffPending(site: SessionSite, requirement?: 'choice') {
  return runAccountSession(site, async (read, save) => {
    const trace = beginDiagnosticTrace('session', 'save', { source: site, store: 'account-session', isRecovery: true });
    try {
      const snapshot = priorSession(await read('before-write'), site);
      const record = storedSession(snapshot?.currentUser, snapshot?.logoutPending);
      record.handoffPending = true;
      if (requirement === 'choice' || snapshot?.handoffPending === 'choice') record.choiceRequired = true;
      await save(record);
      finishDiagnosticTrace(trace, 'success', { source: site, state: 'persisted', isRecovery: true });
    } catch (error) {
      finishDiagnosticTrace(trace, 'failure', { source: site, reason: 'storage_error' });
      throw error;
    }
  });
}

export function saveAccountSessionSnapshot(
  snapshot: AccountSessionSnapshot,
  owner?: { isCurrent: () => boolean; completeHandoff?: true }
) {
  return runAccountSession(snapshot.site, async (read, save) => {
    const trace = beginDiagnosticTrace('session', 'save', { source: snapshot.site, store: 'account-session' });
    const record = recordFromSnapshot(snapshot);
    if (!record) {
      finishDiagnosticTrace(trace, 'noop', { source: snapshot.site, state: 'unconfirmed' });
      return false;
    }
    try {
      markDiagnosticStage(trace, 'persist', { state: 'started' });
      // Ordinary account saves cannot complete a handoff owned by a still-open page.
      if (!owner?.completeHandoff) {
        const pending = snapshot.handoffPending ? snapshot : priorSession(await read('before-write'), snapshot.site);
        if (pending?.handoffPending) record.handoffPending = true;
        if (pending?.handoffPending === 'choice' && record.state === 'authenticated') record.choiceRequired = true;
      }
      if (owner && !owner.isCurrent()) {
        finishDiagnosticTrace(trace, 'stale', { source: snapshot.site, reason: 'superseded' });
        return false;
      }
      await save(record);
      finishDiagnosticTrace(trace, 'success', { source: snapshot.site, state: 'persisted' });
      return true;
    } catch (error) {
      finishDiagnosticTrace(trace, 'failure', { source: snapshot.site, reason: 'storage_error' });
      throw error;
    }
  });
}

export function loadPendingAccountMigrations() {
  return operations.run(MIGRATION_STORAGE_KEY, async () => {
    const trace = beginDiagnosticTrace('session', 'load', { store: 'account-session-migration' });
    try {
      const marker = await readStoredAccountKey(MIGRATION_STORAGE_KEY, 'restore');
      // Older installs only recorded completion for the whole app.
      const pending = marker?.startsWith('pending:') ? marker.slice('pending:'.length).split(',') : null;
      const remaining = marker === '1' ? [] : sessionSources.filter((site) => !pending || pending.includes(site));
      finishDiagnosticTrace(trace, 'success', { state: remaining.length ? 'missing' : 'complete' });
      return remaining;
    } catch {
      finishDiagnosticTrace(trace, 'failure', { reason: 'storage_error' });
      throw new Error('本机账号迁移标记读取失败。');
    }
  });
}

export function savePendingAccountMigrations(remaining: readonly SessionSite[]) {
  return operations.run(MIGRATION_STORAGE_KEY, async () => {
    const trace = beginDiagnosticTrace('session', 'save', { store: 'account-session-migration' });
    try {
      await AsyncStorage.setItem(MIGRATION_STORAGE_KEY, remaining.length ? 'pending:' + remaining.join(',') : '1');
      finishDiagnosticTrace(trace, 'success', { state: 'persisted' });
    } catch (error) {
      finishDiagnosticTrace(trace, 'failure', { reason: 'storage_error' });
      throw error;
    }
  });
}

function cleanPendingLinuxDoOtpAuth(value: unknown): PendingLinuxDoOtpAuth | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Partial<PendingLinuxDoOtpAuth>;
  if (candidate.version !== 1) return null;
  const attemptId = normalizedString(candidate.attemptId);
  const keyAlias = normalizedString(candidate.keyAlias);
  const nonce = normalizedString(candidate.nonce);
  const clientId = normalizedString(candidate.clientId);
  const createdAt =
    typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt) && candidate.createdAt > 0
      ? candidate.createdAt
      : null;
  const initialBaseline = normalizeInitialAuthBaseline(candidate.initialBaseline, 'linuxdo');
  if (!attemptId || !keyAlias || !nonce || !clientId || createdAt === null || !initialBaseline) {
    return null;
  }
  return {
    version: 1,
    attemptId,
    keyAlias,
    nonce,
    clientId,
    createdAt,
    initialBaseline
  };
}

function parsePendingLinuxDoOtpAuth(raw: string | null): PendingLinuxDoOtpAuth | null {
  if (!raw) return null;
  try {
    return cleanPendingLinuxDoOtpAuth(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function isPendingLinuxDoOtpAuthExpired(pending: Pick<PendingLinuxDoOtpAuth, 'createdAt'>, now = Date.now()) {
  return now - pending.createdAt >= PENDING_LINUXDO_OTP_AUTH_TTL_MS;
}

export function savePendingLinuxDoOtpAuth(pending: PendingLinuxDoOtpAuth, isCurrent?: () => boolean) {
  return operations.run(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, async () => {
    if (isCurrent?.() === false) throw new Error('浏览器授权已取消。');
    const trace = beginDiagnosticTrace('session', 'save', { source: 'linuxdo', store: 'account-session' });
    const record = cleanPendingLinuxDoOtpAuth(pending);
    if (!record) {
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: 'invalid_request', state: 'invalid' });
      throw new Error('待完成的 linux.do 浏览器授权记录无效。');
    }
    try {
      await AsyncStorage.setItem(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, JSON.stringify(record));
      failedOtpCancellations.clear();
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'persisted' });
      return record;
    } catch (error) {
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: 'storage_error', state: 'failed' });
      throw error;
    }
  });
}

export function loadPendingLinuxDoOtpAuth(now = Date.now()) {
  return operations.run(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, async () => {
    const trace = beginDiagnosticTrace('session', 'load', { source: 'linuxdo', store: 'account-session' });
    try {
      const raw = await readStoredAccountKey(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, 'restore');
      if (!raw) {
        finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'missing' });
        return null;
      }
      const record = parsePendingLinuxDoOtpAuth(raw);
      if (!record || failedOtpCancellations.has(record.attemptId) || isPendingLinuxDoOtpAuthExpired(record, now)) {
        try {
          await AsyncStorage.removeItem(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY);
        } catch {
          finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: 'storage_error', state: 'failed' });
          return null;
        }
        finishDiagnosticTrace(trace, 'partial', {
          source: 'linuxdo',
          state: record ? 'cleared' : 'invalid',
          reason: record ? 'stale' : 'invalid_response'
        });
        return null;
      }
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'restored' });
      return record;
    } catch {
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: 'storage_error', state: 'failed' });
      throw new Error('本机待完成授权记录读取失败。');
    }
  });
}

export function claimPendingLinuxDoOtpAuth(attemptId: string, now = Date.now()) {
  return removeMatchingOtpAuth(attemptId, { kind: 'claim', now });
}

export function clearPendingLinuxDoOtpAuthIfMatch(attemptId: string) {
  return removeMatchingOtpAuth(attemptId, { kind: 'clear' });
}

function removeMatchingOtpAuth(attemptId: string, action: { kind: 'claim'; now: number } | { kind: 'clear' }) {
  return operations.run(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, async () => {
    const trace = beginDiagnosticTrace('session', 'clear', { source: 'linuxdo', store: 'account-session' });
    const targetAttemptId = normalizedString(attemptId);
    if (!targetAttemptId) {
      finishDiagnosticTrace(trace, 'noop', { source: 'linuxdo', state: 'unchanged', reason: 'invalid_request' });
      return false;
    }
    try {
      const raw = await readStoredAccountKey(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY, 'before-write');
      const record = parsePendingLinuxDoOtpAuth(raw);
      if (!record || record.attemptId !== targetAttemptId) {
        const claiming = action.kind === 'claim';
        finishDiagnosticTrace(trace, claiming ? 'stale' : 'noop', {
          source: 'linuxdo',
          state: 'unchanged',
          reason: record ? 'superseded' : claiming ? 'stale' : 'missing_target'
        });
        return false;
      }
      if (
        action.kind === 'claim' &&
        (failedOtpCancellations.has(targetAttemptId) || isPendingLinuxDoOtpAuthExpired(record, action.now))
      ) {
        finishDiagnosticTrace(trace, 'stale', { source: 'linuxdo', state: 'unchanged', reason: 'stale' });
        return false;
      }
      await AsyncStorage.removeItem(PENDING_LINUXDO_OTP_AUTH_STORAGE_KEY);
      failedOtpCancellations.delete(targetAttemptId);
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'cleared' });
      return true;
    } catch (error) {
      if (action.kind === 'clear') failedOtpCancellations.add(targetAttemptId);
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: 'storage_error', state: 'failed' });
      throw error;
    }
  });
}
