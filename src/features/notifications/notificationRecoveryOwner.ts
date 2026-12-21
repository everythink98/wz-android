import type { SourceErrorInfo } from '@/domain/forum/models';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { NotificationInboxRuntime } from './NotificationRouteRuntime';
import { notificationReadAction } from './notificationReadBlocks';

type Ticket = Readonly<{ controller: AbortController }>;
type Recovery = { kind: 'idle' } | { kind: 'preparing' | 'settled'; ticket: Ticket };

export function createNotificationRecoveryOwner() {
  let state: Recovery = { kind: 'idle' };
  return {
    get pending() {
      return state.kind === 'preparing';
    },
    begin() {
      if (state.kind === 'preparing') return null;
      if (state.kind !== 'idle') state.ticket.controller.abort();
      const ticket = { controller: new AbortController() };
      state = { kind: 'preparing', ticket };
      return ticket;
    },
    current(ticket: Ticket) {
      return state.kind !== 'idle' && state.ticket === ticket && !ticket.controller.signal.aborted;
    },
    settled(ticket: Ticket) {
      if (state.kind !== 'idle' && state.ticket === ticket) state = { kind: 'settled', ticket };
    },
    cancel(ticket?: Ticket) {
      if (state.kind === 'idle' || (ticket && state.ticket !== ticket)) return;
      state.ticket.controller.abort();
      state = { kind: 'idle' };
    }
  };
}

export async function retryNotificationRead({
  source,
  runtime,
  error,
  surfaceCurrent,
  current,
  recovery,
  read,
  failureLabel,
  reportVerification,
  trace
}: {
  source: NotificationSource;
  runtime: Pick<NotificationInboxRuntime, 'notify' | 'openAccountSurface' | 'reconcileAccountStatus'>;
  error?: SourceErrorInfo;
  surfaceCurrent(): boolean;
  current(): boolean;
  recovery: ReadRecovery;
  read(reconciled: boolean): void | Promise<unknown>;
  failureLabel?: string;
  reportVerification?(info: SourceErrorInfo): void;
  trace?: DiagnosticTrace;
}) {
  let info = error;
  let action = notificationReadAction(info);
  let reconciled = false;
  if (action === 'retry') {
    if (trace) markDiagnosticStage(trace, 'credential', { source, state: 'session-check' });
    const result = await runtime.reconcileAccountStatus(source);
    if (trace)
      markDiagnosticStage(trace, 'credential', {
        source,
        isAccountConfirmed: result.status === 'same',
        isAnonymous: result.status === 'anonymous'
      });
    if (result.status === 'anonymous' && surfaceCurrent()) {
      await runtime.openAccountSurface(source, '登录已失效，请重新登录。');
      if (trace) finishDiagnosticTrace(trace, 'blocked', { source, state: 'open', reason: 'login_required' });
      return;
    }
    if (!current()) return;
    if (result.status === 'unknown') {
      if (result.errorInfo.kind !== 'verification-required') {
        runtime.notify((failureLabel ? failureLabel + '；' : '') + '账号状态暂不可确认：' + result.error);
        if (trace) finishDiagnosticTrace(trace, 'blocked', { source, reason: 'identity_unavailable' });
        return;
      }
      info = result.errorInfo;
      action = 'verify';
      reportVerification?.(info);
    } else if (result.status === 'same') {
      reconciled = true;
    } else return;
  }
  if (!current()) return;
  if (info && action !== 'retry') {
    const needsVerification = action === 'verify';
    const reason = needsVerification ? 'verification_required' : 'login_required';
    const accepted = await runtime.openAccountSurface(source, info.message, needsVerification ? recovery : undefined);
    if (accepted === false) {
      if (trace) finishDiagnosticTrace(trace, 'blocked', { source, reason });
      return;
    }
    if (trace) markDiagnosticStage(trace, 'guard', { source, state: 'open', reason });
    if (trace) finishDiagnosticTrace(trace, 'blocked', { source, state: 'open', reason });
  } else {
    await read(reconciled);
  }
}
