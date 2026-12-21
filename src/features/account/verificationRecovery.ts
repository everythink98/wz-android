import { canResumePublicRead } from '@/domain/forum/readPlan';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { isSameSessionScope, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { LinuxDoVerificationRecovery, ReadRecovery } from '@/platform/query/readRecovery';

export type RecoveryScope = Readonly<
  Pick<SessionRuntimeSnapshot, 'identityKey' | 'identityTrust' | 'sessionEpoch' | 'sourceEnabled'>
>;

export function sameRecoveryScope(left: RecoveryScope, right: RecoveryScope) {
  return (
    isSameSessionScope(left, right) &&
    left.identityTrust === right.identityTrust &&
    left.sourceEnabled === true &&
    right.sourceEnabled === true
  );
}

type IdentityResult = AccountReconcileResult['status'];
// Login may establish a different account. A pending read belongs to the original visit only.
export function nodeSeekAfterCheck(status: IdentityResult, read: ReadRecovery | null, sameAccount: boolean) {
  if (!read) {
    if (status === 'same') return 'signed-in';
    return status === 'changed' ? 'new-account' : 'wait';
  }
  if (status === 'changed' || !sameAccount) return 'cancel';
  if (status !== 'same' && status !== 'anonymous') return 'wait';
  return read.isCurrent() ? 'resume' : 'cancel';
}

// A Linux.do session can have several independent targets. Public pages can continue without a login,
// but account-scoped reads and the separately authorized reading record cannot.
export function linuxDoReadDecision(
  read: LinuxDoVerificationRecovery,
  anonymousOnly: boolean,
  sameAccount: boolean,
  isActive: (read: LinuxDoVerificationRecovery) => boolean
) {
  if (anonymousOnly && ('kind' in read || !canResumePublicRead('linuxdo', read.plans))) return 'login-required';
  if (!sameAccount || !isActive(read) || ('kind' in read && read.isExpired?.())) return 'stale';
  return 'resume';
}

export type VerificationAction =
  | { purpose: 'website'; read?: never }
  | { purpose: 'account' | 'logout'; recheck: () => Promise<void>; read?: never }
  | { purpose: 'read'; read: ReadRecovery };

// Callers own the checking generation and consume the decision before awaiting a result.
// The callback for a read can retire itself on success. Recheck the owner, not the retired read, afterwards.
type VerifiedRead =
  | { site: 'nodeseek' | 'yaohuo' | 'connect'; read: ReadRecovery }
  | { site: 'linuxdo'; read: LinuxDoVerificationRecovery };
export async function resumeVerifiedRead({ read }: VerifiedRead, signal: AbortSignal): Promise<ReadResumeOutcome> {
  if (signal.aborted) return 'stale';
  const outcome = 'kind' in read ? await read.resume() : await read.resume(signal);
  return signal.aborted ? 'stale' : outcome;
}

export async function continueWebsiteVerification(
  action: VerificationAction,
  target: 'connect' | 'yaohuo' | 'nodeseek' | 'linuxdo',
  signal: AbortSignal
) {
  if (signal.aborted) return 'stale' as const;
  switch (action.purpose) {
    case 'website':
      return 'manual' as const;
    case 'logout':
    case 'account':
      await action.recheck();
      return 'checked' as const;
    case 'read': {
      if ((target !== 'connect' && target !== 'yaohuo') || !action.read.isCurrent()) return 'stale' as const;
      return resumeVerifiedRead({ site: target, read: action.read }, signal);
    }
  }
}
