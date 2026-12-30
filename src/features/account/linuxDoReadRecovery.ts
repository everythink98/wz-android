import { hashKey, type QueryClient } from '@tanstack/react-query';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { errorMessage } from '@/platform/network/errors';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace, DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { getQueryEntry } from '@/platform/query/queryEntry';
import type { LinuxDoVerificationRecovery } from '@/forum/readRecovery';
import { linuxDoReadDecision, resumeVerifiedRead, sameRecoveryScope, type RecoveryScope } from './verificationRecovery';

export type RecoveryTarget = {
  id: string;
  recovery: LinuxDoVerificationRecovery;
  outcome: 'pending' | ReadResumeOutcome;
  error?: string;
};

export type RecoverySession = {
  scope: RecoveryScope;
  phase: 'web' | 'checking' | 'result';
  routeKey?: string;
  targets: RecoveryTarget[];
  lastCheckTraceId?: string;
};

function queryUpdateStamp(query: { state: { errorUpdateCount: number; dataUpdateCount?: number } }) {
  return `${query.state.errorUpdateCount}:${query.state.dataUpdateCount ?? 0}`;
}

function isPendingRecoveryTarget(target: Pick<RecoveryTarget, 'outcome'>) {
  return target.outcome === 'pending' || target.outcome === 'verification-required';
}

export type RecoveryResult = Pick<RecoveryTarget, 'outcome' | 'error'> & { kind: 'reading' | 'page' };

export function recoveryResults(session?: RecoverySession): RecoveryResult[] {
  return (
    session?.targets.map(({ recovery, outcome, error }) => ({
      kind: 'kind' in recovery ? 'reading' : 'page',
      outcome,
      error
    })) ?? []
  );
}

// The operation and its presentation use the same decision. A target which
// already settled must never re-enter the pending set on an interruption.
export function recoveryStatus(results: readonly RecoveryResult[]) {
  const canRetry = results.some(isPendingRecoveryTarget);
  const blocked = results.some((result) => result.outcome === 'verification-required');
  const completed = results.length > 0 && results.every((result) => result.outcome === 'completed');
  const hasPage = results.some((result) => result.kind === 'page');
  const hasReading = results.some((result) => result.kind === 'reading');
  const pendingReading = results.some((result) => result.kind === 'reading' && isPendingRecoveryTarget(result));
  return { canRetry, blocked, completed, hasPage, hasReading, pendingReading };
}

export function markReadingRecovery(
  trace: DiagnosticTrace | null,
  recovery: LinuxDoVerificationRecovery,
  state: DiagnosticFields['readingRecoveryState']
) {
  if (trace && 'kind' in recovery) {
    markDiagnosticStage(trace, 'apply', { source: 'linuxdo', batchId: recovery.batchId, readingRecoveryState: state });
  }
}

const expiredReading = '待同步阅读记录已过期或失效，本次未补发。';
type Target = Pick<RecoveryTarget, 'recovery'>;

// Dismissal belongs to a particular visit or query result. It survives a panel
// close, but a new explicit request may use the same page again.
export function createLinuxDoReadRecovery(client: QueryClient) {
  const canceled = new WeakSet<LinuxDoVerificationRecovery>();
  const dismissedGroups = new WeakSet<object>();
  const dismissedQueries = new WeakMap<object, string>();
  const isCurrent = (read: LinuxDoVerificationRecovery) => !canceled.has(read) && read.isCurrent();

  function cancel({ recovery }: Target) {
    if (canceled.has(recovery)) return;
    canceled.add(recovery);
    if (recovery.cancel) recovery.cancel();
    else if (!('kind' in recovery)) void client.cancelQueries({ queryKey: recovery.queryKey, exact: true });
  }
  function dismiss({ recovery }: Target) {
    if (!('kind' in recovery)) {
      if (recovery.dismissalGroup) dismissedGroups.add(recovery.dismissalGroup);
      const query = getQueryEntry(client, recovery.queryKey);
      if (query) dismissedQueries.set(query, queryUpdateStamp(query));
    }
    cancel({ recovery });
  }
  function cancelPending(session: RecoverySession | undefined, stop = cancel) {
    let stoppedReading = false;
    for (const target of session?.targets ?? []) {
      if (target.outcome === 'completed') continue;
      if ('kind' in target.recovery) stoppedReading = true;
      stop(target);
    }
    return stoppedReading;
  }
  function admit(recovery: LinuxDoVerificationRecovery, notify: (message: string) => void): RecoveryTarget | undefined {
    if (!isCurrent(recovery)) return;
    if ('kind' in recovery) {
      if (recovery.isExpired?.()) {
        cancel({ recovery });
        notify(expiredReading);
        return;
      }
      return { id: 'reading:' + recovery.batchId, recovery, outcome: 'pending' };
    }
    const { dismissalGroup, explicit, queryKey } = recovery;
    if (dismissalGroup) {
      if (explicit) dismissedGroups.delete(dismissalGroup);
      else if (dismissedGroups.has(dismissalGroup)) return;
    }
    if (!explicit) {
      const query = getQueryEntry(client, queryKey);
      if (query && dismissedQueries.get(query) === queryUpdateStamp(query)) return;
      if (query) dismissedQueries.delete(query);
    }
    return { id: hashKey(queryKey), recovery, outcome: 'pending' };
  }

  function eligible(
    target: RecoveryTarget,
    sameAccount: boolean,
    anonymousOnly: boolean,
    trace: DiagnosticTrace | null
  ) {
    if (!isPendingRecoveryTarget(target)) return false;
    const { recovery } = target;
    const decision = linuxDoReadDecision(recovery, anonymousOnly, sameAccount);
    if (decision === 'resume') return true;
    markReadingRecovery(trace, recovery, 'stale');
    target.outcome = 'stale';
    target.error =
      'kind' in recovery
        ? expiredReading
        : decision === 'login-required'
          ? '当前为未登录状态，无法继续该账号读取。'
          : '原页面已离开或账号已变化。';
    cancel(target);
    return false;
  }

  function validate(
    session: RecoverySession,
    getScope: () => RecoveryScope,
    trace: DiagnosticTrace | null,
    anonymousOnly = false
  ) {
    let pending = false;
    for (const target of session.targets) {
      if (eligible(target, sameRecoveryScope(session.scope, getScope()), anonymousOnly, trace)) pending = true;
    }
    return pending;
  }

  async function resume(
    session: RecoverySession,
    signal: AbortSignal,
    trace: DiagnosticTrace,
    current: () => boolean,
    getScope: () => RecoveryScope,
    anonymousOnly: boolean
  ) {
    // Newly joined or replaced reads need their own check. Recheck the next
    // target after every await. Only its original owner may accept the result.
    const targets = [...session.targets];
    validate(session, getScope, trace, anonymousOnly);
    for (const [index, target] of targets.entries()) {
      if (!current()) return;
      if (session.targets[index] !== target || !isPendingRecoveryTarget(target)) continue;
      if (index > 0 && !eligible(target, sameRecoveryScope(session.scope, getScope()), anonymousOnly, trace)) continue;
      const { recovery } = target;
      markReadingRecovery(trace, recovery, 'resuming');
      let outcome: ReadResumeOutcome;
      let failure: string | undefined;
      try {
        outcome = await resumeVerifiedRead({ site: 'linuxdo', read: recovery }, signal);
      } catch (error) {
        outcome = 'failed';
        failure = errorMessage(error);
      }
      if (!current()) return;
      if (session.targets[index] !== target) continue;
      if (outcome === 'failed' && !failure) {
        if ('kind' in recovery) failure = recovery.failureMessage;
        else {
          const error = getQueryEntry(client, recovery.queryKey)?.state.error;
          if (error) failure = errorMessage(error);
        }
      }
      target.outcome = outcome;
      target.error = failure;
      markReadingRecovery(trace, recovery, outcome === 'verification-required' ? 'blocked' : outcome);
    }
  }
  function interrupt(
    session: RecoverySession,
    message: string,
    reason: 'verification-required' | 'failed',
    trace: DiagnosticTrace | null
  ) {
    for (const target of session.targets) {
      if (!isPendingRecoveryTarget(target)) continue;
      target.error = message;
      target.outcome = reason;
      if (reason === 'failed') {
        markReadingRecovery(trace, target.recovery, 'failed');
        cancel(target);
      }
    }
  }
  return { isCurrent, cancel, dismiss, cancelPending, admit, validate, resume, interrupt };
}
