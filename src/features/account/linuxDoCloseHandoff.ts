import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { LinuxDoVerificationRecovery, LinuxDoVerificationRequest } from '@/platform/query/readRecovery';

const LINUXDO_PANEL_CLOSE_SETTLE_MS = 350;
type CancelRecovery = (target: { recovery: LinuxDoVerificationRecovery }) => void;
type CloseHooks = {
  visible: () => boolean;
  openLogin: (startAtChallenge: boolean) => boolean;
  loginCanceled: () => void;
  isCurrent: (recovery: LinuxDoVerificationRecovery) => boolean;
  verification: () =>
    ((message?: string, request?: LinuxDoVerificationRequest, routeKey?: string) => Promise<boolean>) | null;
};

type QueuedLinuxDoVerification =
  | { phase: 'login-pending'; trace: DiagnosticTrace; startAtChallenge: boolean }
  | {
      phase: 'verification-pending';
      trace: DiagnosticTrace;
      message: string;
      promise: Promise<boolean>;
      request?: LinuxDoVerificationRequest;
      routeKey?: string;
      resolve: (accepted: boolean) => void;
    };

function cancelQueuedVerification(
  queued: QueuedLinuxDoVerification | undefined,
  cancel: CancelRecovery,
  reason: 'canceled' | 'superseded',
  closeReason?: AuthSurfaceCloseReason
) {
  if (!queued) return;
  finishDiagnosticTrace(queued.trace, 'canceled', { source: 'linuxdo', reason, ...(closeReason && { closeReason }) });
  if (queued.phase !== 'verification-pending') return;
  if (queued.request && 'resume' in queued.request) cancel({ recovery: queued.request });
  queued.resolve(false);
}

function resume(queued: QueuedLinuxDoVerification, hooks: CloseHooks) {
  if (queued.phase === 'login-pending') {
    const opened = hooks.openLogin(queued.startAtChallenge);
    finishDiagnosticTrace(queued.trace, opened ? 'success' : 'blocked', {
      source: 'linuxdo',
      state: opened ? 'open' : 'disabled',
      isRecovery: false,
      ...(opened ? {} : { reason: 'source_disabled' })
    });
    if (!opened) hooks.loginCanceled();
    return;
  }
  const recovery = queued.request && 'resume' in queued.request ? queued.request : undefined;
  if (recovery && !hooks.isCurrent(recovery)) {
    finishDiagnosticTrace(queued.trace, 'stale', { source: 'linuxdo', reason: 'stale' });
    queued.resolve(false);
    return;
  }
  const showQueued = hooks.verification();
  if (!showQueued) {
    finishDiagnosticTrace(queued.trace, 'blocked', { source: 'linuxdo', reason: 'not_ready' });
    queued.resolve(false);
    return;
  }
  markDiagnosticStage(queued.trace, 'apply', { source: 'linuxdo', state: 'resuming' });
  void showQueued(queued.message, queued.request, queued.routeKey).then(
    (accepted) => {
      finishDiagnosticTrace(queued.trace, accepted ? 'success' : 'blocked', {
        source: 'linuxdo',
        state: accepted ? 'open' : 'read-blocked',
        isRecovery: Boolean(recovery),
        ...(accepted ? {} : { reason: 'not_ready' })
      });
      queued.resolve(accepted);
    },
    (error) => {
      finishDiagnosticTrace(queued.trace, 'failure', {
        source: 'linuxdo',
        reason: normalizeDiagnosticReason(error)
      });
      queued.resolve(false);
    }
  );
}

type Closing = {
  request?: QueuedLinuxDoVerification;
  timer?: ReturnType<typeof setTimeout>;
};

// Only the active close owns a pending request. Detach it before invoking callbacks that can open another panel.
export function createLinuxDoCloseHandoff() {
  let closing: Closing | undefined;
  return {
    isClosing: () => closing !== undefined,
    begin() {
      if (closing) throw new Error('linux.do panel is already closing');
      const owner: Closing = {};
      closing = owner;
      return (waitForAnimation: boolean, hooks: CloseHooks) => {
        if (closing !== owner) return;
        const settle = () => {
          if (closing !== owner || hooks.visible()) return;
          closing = undefined;
          if (owner.request) resume(owner.request, hooks);
        };
        if (waitForAnimation) owner.timer = setTimeout(settle, LINUXDO_PANEL_CLOSE_SETTLE_MS);
        else settle();
      };
    },
    queueLogin(startAtChallenge: boolean, cancel: CancelRecovery) {
      if (!closing) return false;
      const queued = closing.request;
      closing.request = {
        phase: 'login-pending',
        startAtChallenge,
        trace:
          queued?.phase === 'login-pending'
            ? queued.trace
            : beginDiagnosticTrace('webview', 'open', { source: 'linuxdo', state: 'queued', isRecovery: false })
      };
      if (queued?.phase === 'verification-pending') cancelQueuedVerification(queued, cancel, 'superseded');
      return true;
    },
    queueVerification(
      message: string,
      request: LinuxDoVerificationRequest | undefined,
      routeKey: string | undefined,
      cancel: CancelRecovery,
      loginCanceled: () => void
    ) {
      if (!closing) return;
      const previousQueued = closing.request;
      if (
        previousQueued?.phase === 'verification-pending' &&
        previousQueued.request === request &&
        previousQueued.routeKey === routeKey
      ) {
        markDiagnosticStage(previousQueued.trace, 'guard', {
          source: 'linuxdo',
          reason: 'duplicate',
          state: 'queued'
        });
        previousQueued.message = message;
        return previousQueued.promise;
      }

      const { promise, resolve } = Promise.withResolvers<boolean>();
      closing.request = {
        phase: 'verification-pending',
        trace: beginDiagnosticTrace('webview', 'recover', {
          source: 'linuxdo',
          state: 'queued',
          isRecovery: Boolean(request && 'resume' in request)
        }),
        message,
        promise,
        request,
        routeKey,
        resolve
      };
      cancelQueuedVerification(previousQueued, cancel, 'superseded');
      if (previousQueued?.phase === 'login-pending') loginCanceled();
      return promise;
    },
    cancel(cancel: CancelRecovery, reason: AuthSurfaceCloseReason) {
      if (!closing) return false;
      const queued = closing.request;
      closing.request = undefined;
      cancelQueuedVerification(queued, cancel, 'canceled', reason);
      return queued?.phase === 'login-pending';
    },
    cancelBackgroundLogin() {
      if (closing?.request?.phase !== 'login-pending') return false;
      const { trace } = closing.request;
      closing.request = undefined;
      finishDiagnosticTrace(trace, 'canceled', { source: 'linuxdo', reason: 'canceled', state: 'background' });
      return true;
    },
    dispose(cancel: CancelRecovery) {
      const owner = closing;
      closing = undefined;
      if (!owner) return;
      clearTimeout(owner.timer);
      cancelQueuedVerification(owner.request, cancel, 'canceled');
    }
  };
}
