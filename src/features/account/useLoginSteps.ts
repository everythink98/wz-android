import { useEffect, useLayoutEffect, type RefObject } from 'react';
import { reduceCustomLoginState, type CustomLoginState } from '@/domain/session/customLoginMachine';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { waitForLinuxDoLoginInitialization, type LinuxDoLoginPage } from './linuxDoLoginInitialization';

export type CustomLoginCheck = {
  isCurrent(): boolean;
  accept(result: AccountReconcileResult): boolean;
};

export type LoginCheckActions = {
  handoffLinuxDoCookies: (parentTraceId?: string) => Promise<void>;
  onConfirmedReauthentication: (site: SessionSite) => void;
  reconcileAccountStatus: (site: SessionSite, check: CustomLoginCheck) => Promise<AccountReconcileResult>;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
};

export type PrepareBrowserLogin = (
  step: Extract<CustomLoginState, { phase: 'browser_otp_prepare' }>,
  isCurrent: () => boolean
) => void;

type LoginSteps = {
  login: { readonly current: CustomLoginState | null; readonly signal: AbortSignal };
  state: CustomLoginState | null;
  appActive: boolean;
  optionsRef: RefObject<LoginCheckActions>;
  page: RefObject<LinuxDoLoginPage | null>;
  dispatch: (event: Parameters<typeof reduceCustomLoginState>[1]) => CustomLoginState | null;
  prepareBrowser: PrepareBrowserLogin;
  finishCheck: (next: CustomLoginState | null, sessionId: string) => void;
};

function initialize(
  { sessionId, attemptId }: Extract<CustomLoginState, { phase: 'session_init' }>,
  isCurrent: () => boolean,
  page: LoginSteps['page'],
  dispatch: LoginSteps['dispatch']
) {
  void waitForLinuxDoLoginInitialization(() => page.current, isCurrent).then(
    (initialized) => {
      if (!isCurrent()) return;
      if (initialized) {
        dispatch({ type: 'session-init-completed', sessionId, attemptId });
      } else {
        dispatch({
          type: 'session-init-failed',
          sessionId,
          attemptId,
          message: '网站登录初始化尚未完成，请稍后重试。'
        });
      }
    },
    (error: unknown) => {
      if (!isCurrent()) return;
      dispatch({
        type: 'session-init-failed',
        sessionId,
        attemptId,
        message: errorMessage(error) || '网站登录初始化超时，请稍后重试。'
      });
    }
  );
}

async function verify(
  current: Extract<CustomLoginState, { phase: 'verifying' }>,
  isCurrent: () => boolean,
  optionsRef: LoginSteps['optionsRef'],
  dispatch: LoginSteps['dispatch'],
  finishCheck: LoginSteps['finishCheck']
) {
  const { sessionId, attemptId, site } = current;

  const verificationEvent = (reconciled: AccountReconcileResult) =>
    ({ type: 'verify-resolved', sessionId, attemptId, reconciled }) as const;
  let reconciled: AccountReconcileResult;
  try {
    if (site === 'linuxdo') {
      await optionsRef.current.handoffLinuxDoCookies();
      if (!isCurrent()) return;
    }
    reconciled = await optionsRef.current.reconcileAccountStatus(site, {
      isCurrent,
      accept: (result) => reduceCustomLoginState(current, verificationEvent(result)).phase === 'confirmed'
    });
  } catch (error) {
    reconciled = { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(site, error) };
  }
  if (!isCurrent()) return;
  const event = verificationEvent(reconciled);
  const nextPhase = reduceCustomLoginState(current, event).phase;
  if (site === 'linuxdo' && nextPhase !== 'confirmed' && nextPhase !== 'confirmation_pending') {
    try {
      await optionsRef.current.prepareLinuxDoCookieResponseBarrier();
    } catch {
      if (isCurrent()) dispatch({ ...event, reopenError: '登录会话交接未完成，请重新检测或重新打开登录。' });
      return;
    }
  }
  if (!isCurrent()) return;
  const next = dispatch(event);
  if (site === 'yaohuo' && next?.lastOutcome) {
    const outcome = next.lastOutcome;
    const pageStatus = outcome.actualUser
      ? 'logged-in'
      : outcome.kind === 'still-logged-out'
        ? 'logged-out'
        : 'unknown';
    finishDiagnosticTrace(createTrace('credential', 'check'), outcome.confirmed ? 'success' : 'partial', {
      source: site,
      pageStatus
    });
  }
  // Identity changes already advance the session during reconciliation.
  if (next?.phase === 'confirmed' && next.outcome.kind === 'confirmed-reauth' && reconciled.status === 'same') {
    optionsRef.current.onConfirmedReauthentication(site);
  }
  finishCheck(next, sessionId);
}

// Re-entering the same attempt after a challenge creates a new state object.
// Only the committed step can complete. Cleanup also retires work on unmount.
export function useLoginSteps({
  login,
  state,
  appActive,
  optionsRef,
  page,
  dispatch,
  prepareBrowser,
  finishCheck
}: LoginSteps) {
  const verification = state?.phase === 'verifying' ? state : null;
  useLayoutEffect(() => {
    const current = verification;
    if (
      !current ||
      login.current !== current ||
      current.pendingReceipt.kind !== 'uncertain' ||
      current.pendingReceipt.reason !== 'site-login-webview'
    )
      return;
    const interrupt = () =>
      dispatch({
        type: 'verify-resolved',
        sessionId: current.sessionId,
        attemptId: current.attemptId,
        reconciled: { status: 'stale' }
      });
    if (appActive) return subscribeBackground(interrupt);
    interrupt();
  }, [appActive, verification, dispatch, login]);

  const step =
    state?.phase === 'browser_otp_prepare' ||
    (state?.phase === 'session_init' && !state.challengeVisible && !state.resumeOtp)
      ? state
      : verification;
  useEffect(() => {
    const lifetime = login.signal;
    if (!step || lifetime.aborted || login.current !== step) return;
    let retired = false;
    const isCurrent = () => !retired && !lifetime.aborted && login.current === step;
    switch (step.phase) {
      case 'browser_otp_prepare':
        prepareBrowser(step, isCurrent);
        break;
      case 'session_init':
        initialize(step, isCurrent, page, dispatch);
        break;
      case 'verifying':
        void verify(step, isCurrent, optionsRef, dispatch, finishCheck);
        break;
    }
    return () => {
      retired = true;
    };
  }, [step, login, page, optionsRef, dispatch, prepareBrowser, finishCheck]);
}
