import type { IdentityTrust, SessionSite } from './siteSessionState';

export type SessionRuntimeSnapshot = {
  source: SessionSite;
  authenticated: boolean;
  sessionTransitionPending: boolean;
  identityKey: string;
  identityTrust: IdentityTrust;
  sessionEpoch: number;
  sourceEnabled: boolean;
};
export type WritableSessionSnapshot = SessionRuntimeSnapshot;

export type WritableSessionTicket = Pick<WritableSessionSnapshot, 'source' | 'identityKey' | 'sessionEpoch'>;

type WritableSessionReconcileResult = {
  status: 'anonymous' | 'changed' | 'same' | 'stale' | 'unknown';
};

export class WritableSessionBlockedError extends Error {
  constructor(
    message: string,
    readonly reason:
      'identity_changed' | 'identity_pending' | 'identity_unavailable' | 'login_required' | 'source-disabled' | 'stale'
  ) {
    super(message);
  }
}

function ticketFromSnapshot(snapshot: WritableSessionSnapshot): WritableSessionTicket {
  return {
    source: snapshot.source,
    identityKey: snapshot.identityKey,
    sessionEpoch: snapshot.sessionEpoch
  };
}

export function isConfirmedSession(snapshot: SessionRuntimeSnapshot) {
  return snapshot.sourceEnabled === true && snapshot.authenticated && snapshot.identityTrust === 'confirmed';
}

export function isConfirmedWritableSnapshot(snapshot: SessionRuntimeSnapshot) {
  return isConfirmedSession(snapshot) && !snapshot.sessionTransitionPending;
}

export function isSameSessionScope(
  a: Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'>,
  b: Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'>
) {
  return a.identityKey === b.identityKey && a.sessionEpoch === b.sessionEpoch;
}

export function assertWritableSessionReconciled(result: WritableSessionReconcileResult) {
  if (result.status === 'same') return;
  const reason =
    result.status === 'changed'
      ? 'identity_changed'
      : result.status === 'anonymous'
        ? 'login_required'
        : result.status === 'stale'
          ? 'stale'
          : 'identity_unavailable';
  throw new WritableSessionBlockedError(
    result.status === 'changed'
      ? '账号已切换，请确认当前页面后重试'
      : result.status === 'anonymous'
        ? '当前账号已退出登录'
        : '登录状态暂时无法确认，请重试',
    reason
  );
}

export async function ensureWritableSessionTicket(
  readSnapshot: () => WritableSessionSnapshot,
  reconcile: () => Promise<WritableSessionReconcileResult>
) {
  const before = readSnapshot();
  if (before.sourceEnabled !== true) {
    throw new WritableSessionBlockedError('当前来源已停用', 'source-disabled');
  }
  if (before.sessionTransitionPending) {
    throw new WritableSessionBlockedError('登录页面尚未完成，请关闭后重试', 'identity_pending');
  }
  if (isConfirmedSession(before)) {
    return ticketFromSnapshot(before);
  }
  if (!before.authenticated && before.identityTrust === 'none') {
    throw new WritableSessionBlockedError('当前账号未登录', 'login_required');
  }

  const result = await reconcile();
  const after = readSnapshot();
  if (after.sourceEnabled !== true) {
    throw new WritableSessionBlockedError('当前来源已停用', 'source-disabled');
  }
  assertWritableSessionReconciled(result);
  if (!after.authenticated && after.identityTrust === 'none') {
    throw new WritableSessionBlockedError('当前账号未登录', 'login_required');
  }
  if (!isConfirmedWritableSnapshot(after)) {
    throw new WritableSessionBlockedError(
      '登录状态暂时无法确认，请重试',
      after.identityTrust === 'unknown' ? 'identity_unavailable' : 'identity_pending'
    );
  }
  if (after.source !== before.source || !isSameSessionScope(after, before)) {
    throw new WritableSessionBlockedError('登录状态已变化，请重试', 'identity_changed');
  }
  return ticketFromSnapshot(after);
}

export function validateWritableSessionTicket(ticket: WritableSessionTicket, snapshot: WritableSessionSnapshot) {
  return (
    isConfirmedWritableSnapshot(snapshot) && snapshot.source === ticket.source && isSameSessionScope(ticket, snapshot)
  );
}
