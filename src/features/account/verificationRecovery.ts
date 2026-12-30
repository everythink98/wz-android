import { canResumePublicRead } from '@/domain/forum/readPlan';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { isSameSessionScope, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { LinuxDoVerificationRecovery, ReadRecovery } from '@/forum/readRecovery';

export type RecoveryScope = Readonly<
  Pick<SessionRuntimeSnapshot, 'sourceEnabled' | 'identityTrust' | 'identityKey' | 'sessionEpoch'>
>;

export function sameRecoveryScope(original: RecoveryScope, current: RecoveryScope) {
  return (
    original.sourceEnabled &&
    current.sourceEnabled &&
    original.identityTrust === current.identityTrust &&
    isSameSessionScope(original, current)
  );
}

function valid(read: LinuxDoVerificationRecovery) {
  return read.isCurrent() && !('kind' in read && read.isExpired?.());
}

export function linuxDoReadDecision(read: LinuxDoVerificationRecovery, anonymousOnly: boolean, sameAccount: boolean) {
  if (!sameAccount || !valid(read)) return 'stale';
  if (anonymousOnly && ('kind' in read || !canResumePublicRead('linuxdo', read.plans))) return 'login-required';
  return 'resume';
}

// An account surface can become anonymous while an attached read is paused.
// Public work can resume only if it was anonymous before the handoff too.
export function linuxDoAfterCheck(
  status: Exclude<AccountReconcileResult['status'], 'unknown' | 'stale'>,
  original: RecoveryScope,
  current: RecoveryScope
) {
  if (status === 'changed' || !sameRecoveryScope(original, current) || original.identityTrust === 'unknown')
    return 'stale';
  if (status !== 'anonymous') return 'account';
  return original.identityKey === 'linuxdo:anonymous' && original.identityTrust === 'none' ? 'public' : 'stale';
}

export function nodeSeekAfterCheck(
  status: AccountReconcileResult['status'],
  read: ReadRecovery | null,
  sameAccount: boolean
) {
  if (status === 'unknown' || status === 'stale') return 'wait';
  if (!read) return status === 'anonymous' ? 'wait' : 'success';
  if (!sameAccount || !valid(read)) return 'cancel';
  return status === 'anonymous' && read.plans && !canResumePublicRead('nodeseek', read.plans) ? 'wait' : 'resume';
}

export type VerificationAction =
  | { purpose: 'website'; read?: never }
  | { purpose: 'logout' | 'account'; recheck: () => Promise<void>; read?: never }
  | { purpose: 'read'; read: ReadRecovery };

export async function resumeVerifiedRead(
  read: LinuxDoVerificationRecovery,
  signal: AbortSignal
): Promise<ReadResumeOutcome> {
  if (signal.aborted || !valid(read)) return 'stale';
  const outcome = await read.resume(signal);
  return signal.aborted ? 'stale' : outcome;
}

export async function continueWebsiteVerification(
  action: VerificationAction,
  signal: AbortSignal
): Promise<ReadResumeOutcome> {
  if (action.purpose === 'read') return resumeVerifiedRead(action.read, signal);
  if (!signal.aborted && action.purpose !== 'website') await action.recheck();
  return signal.aborted ? 'stale' : 'completed';
}
