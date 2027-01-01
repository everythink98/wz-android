import { useEffect, useLayoutEffect, type RefObject } from 'react';
import {
  resolveLoginVerification,
  type CustomLoginVerifyingState,
  type CustomLoginState
} from '@/domain/session/customLoginMachine';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';

type LoginResult = AccountReconcileResult & { nextLogin?: CustomLoginState };

export type LoginCheckActions = {
  onConfirmedReauthentication: (site: SessionSite) => void;
  reconcileCustomLogin: (attempt: CustomLoginVerifyingState, isCurrent: () => boolean) => Promise<LoginResult>;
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
  commitState: (next: CustomLoginState) => void;
  prepareBrowser: PrepareBrowserLogin;
  finishCheck: (next: CustomLoginState | null, sessionId: string) => void;
};

async function verify(
  current: CustomLoginVerifyingState,
  isCurrent: () => boolean,
  optionsRef: LoginSteps['optionsRef'],
  commitState: LoginSteps['commitState'],
  finishCheck: LoginSteps['finishCheck']
) {
  const { sessionId, site } = current;
  let reconciled: LoginResult;
  try {
    reconciled = await optionsRef.current.reconcileCustomLogin(current, isCurrent);
  } catch (error) {
    reconciled = { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(site, error) };
  }
  if (!isCurrent()) return;
  const next = reconciled.nextLogin ?? resolveLoginVerification(current, reconciled);
  if (site === 'linuxdo' && next.phase !== 'confirmed' && next.phase !== 'confirmation_pending') {
    try {
      await optionsRef.current.prepareLinuxDoCookieResponseBarrier();
    } catch {
      if (isCurrent())
        commitState(resolveLoginVerification(current, reconciled, '登录会话交接未完成，请重新检测或重新打开登录。'));
      return;
    }
  }
  if (!isCurrent()) return;
  commitState(next);
  if (site === 'yaohuo' && next.lastOutcome) {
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
  if (next.phase === 'confirmed' && next.outcome.kind === 'confirmed-reauth' && reconciled.status === 'same') {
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
  commitState,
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
    const interrupt = () => {
      if (login.current === current) commitState(resolveLoginVerification(current, { status: 'stale' }));
    };
    if (appActive) return subscribeBackground(interrupt);
    interrupt();
  }, [appActive, verification, commitState, login]);

  const step = state?.phase === 'browser_otp_prepare' ? state : verification;
  useEffect(() => {
    const lifetime = login.signal;
    if (!step || lifetime.aborted || login.current !== step) return;
    let retired = false;
    const isCurrent = () => !retired && !lifetime.aborted && login.current === step;
    if (step.phase === 'browser_otp_prepare') prepareBrowser(step, isCurrent);
    else void verify(step, isCurrent, optionsRef, commitState, finishCheck);
    return () => {
      retired = true;
    };
  }, [step, login, optionsRef, commitState, prepareBrowser, finishCheck]);
}
