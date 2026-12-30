import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';
import type { LinuxDoVerificationRecovery as Read, LinuxDoVerificationRequest as Request } from '@/forum/readRecovery';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

type Cancel = (target: { recovery: Read }) => void;
type Hooks = {
  visible: () => boolean;
  openLogin: (startAtChallenge: boolean) => boolean;
  loginCanceled: () => void;
  isCurrent: (read: Read) => boolean;
  verification: () => ((message?: string, request?: Request, routeKey?: string) => Promise<boolean>) | null;
};
type Opening = { trace: DiagnosticTrace } & (
  | { kind: 'login'; challenge: boolean }
  | {
      kind: 'verification';
      message: string;
      request?: Request;
      routeKey?: string;
      result: PromiseWithResolvers<boolean>;
      cancel: Cancel;
    }
);
type Closing = { next?: Opening; timer?: ReturnType<typeof setTimeout> };

function recovery(request?: Request) {
  return request && (!('kind' in request) || request.kind !== 'website') ? request : undefined;
}

function retire(
  next: Opening | undefined,
  cancel: Cancel,
  reason: 'superseded' | 'canceled',
  closeReason?: AuthSurfaceCloseReason
) {
  if (!next) return false;
  finishDiagnosticTrace(next.trace, 'canceled', { source: 'linuxdo', reason, closeReason });
  if (next.kind === 'login') return true;
  next.result.resolve(false);
  const read = recovery(next.request);
  if (read) cancel({ recovery: read });
  return false;
}

async function open(next: Opening, hooks: Hooks) {
  const { trace } = next;
  const login = next.kind === 'login';
  const read = login ? undefined : recovery(next.request);
  let opened = false;
  try {
    if (hooks.visible() || (!login && next.request && !(read ? hooks.isCurrent(read) : next.request.isCurrent()))) {
      finishDiagnosticTrace(trace, 'stale', { source: 'linuxdo', reason: 'superseded' });
      return;
    }
    opened = login
      ? hooks.openLogin(next.challenge)
      : !!(await hooks.verification()?.(next.message, next.request, next.routeKey));
    finishDiagnosticTrace(trace, opened ? 'success' : 'blocked', {
      source: 'linuxdo',
      state: opened ? 'open' : 'disabled',
      isRecovery: !!read,
      reason: opened ? undefined : 'source_disabled'
    });
  } catch {
    finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo' });
  } finally {
    if (login) {
      if (!opened) hooks.loginCanceled();
    } else {
      next.result.resolve(opened);
      if (!opened && read) next.cancel({ recovery: read });
    }
  }
}

export function createLinuxDoCloseHandoff() {
  let closing: Closing | undefined;
  function replace(next: Opening | undefined, cancel: Cancel, reason?: AuthSurfaceCloseReason) {
    if (!closing) return false;
    const previous = closing.next;
    closing.next = next;
    return retire(previous, cancel, next ? 'superseded' : 'canceled', reason);
  }
  return {
    isClosing: () => !!closing,
    begin() {
      const current: Closing = {};
      closing = current;
      return (animated: boolean, hooks: Hooks) => {
        const complete = () => {
          if (closing !== current) return;
          closing = undefined;
          if (current.next) void open(current.next, hooks);
        };
        if (animated) current.timer = setTimeout(complete, 350);
        else complete();
      };
    },
    queueLogin(challenge: boolean, cancel: Cancel) {
      if (!closing) return false;
      if (closing.next?.kind === 'login' && closing.next.challenge === challenge) return true;
      const trace = beginDiagnosticTrace('webview', 'open', { source: 'linuxdo', state: 'queued', isRecovery: false });
      replace({ kind: 'login', challenge, trace }, cancel);
      return true;
    },
    queueVerification(
      message: string,
      request: Request | undefined,
      routeKey: string | undefined,
      cancel: Cancel,
      loginCanceled: () => void
    ) {
      if (!closing) return;
      const previous = closing.next;
      if (previous?.kind === 'verification' && previous.request === request && previous.routeKey === routeKey)
        return previous.result.promise;
      const trace = beginDiagnosticTrace('webview', 'recover', {
        source: 'linuxdo',
        state: 'queued',
        isRecovery: !!recovery(request)
      });
      const result = Promise.withResolvers<boolean>();
      if (replace({ kind: 'verification', message, request, routeKey, result, trace, cancel }, cancel)) loginCanceled();
      return result.promise;
    },
    cancel: (cancel: Cancel, reason: AuthSurfaceCloseReason) => replace(undefined, cancel, reason),
    cancelBackgroundLogin() {
      if (closing?.next?.kind !== 'login') return false;
      return replace(undefined, () => {});
    },
    dispose(cancel: Cancel) {
      const current = closing;
      closing = undefined;
      clearTimeout(current?.timer);
      retire(current?.next, cancel, 'canceled');
    }
  };
}
