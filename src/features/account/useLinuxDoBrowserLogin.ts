import { useEffect, useRef, useState, type RefObject } from 'react';
import { Keyboard } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import {
  awaitsBrowserOtpCallback,
  createCustomLoginState,
  isCustomLoginAttemptCurrent,
  type CustomLoginState,
  type reduceCustomLoginState
} from '@/domain/session/customLoginMachine';
import type { AuthSurfacePreparation } from '@/domain/session/authSurfacePreparation';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { errorMessage } from '@/platform/network/errors';
import type { Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import {
  cancelLinuxDoBrowserOtpAuth,
  claimDiscourseAuthRedirectCallback,
  revokeDiscourseUserApiKey,
  startLinuxDoBrowserOtpAuth
} from '@/sources/discourseUserApiAuth';
import { buildLinuxDoOtpRedeemScript, type Stage2ResultMessage } from './customLoginScripts';
import type { PrepareBrowserLogin } from './useLoginSteps';

const BROWSER_OTP_FOREGROUND_FALLBACK_MS = 1500;
const BROWSER_OTP_LIFETIME_MS = 10 * 60 * 1000;

export type DiscourseAuthRedirectInput = {
  id: number;
  origin: 'cold' | 'warm';
  url: string;
};

export type BrowserLoginActions = {
  ensureNetworkProxyReady: () => Promise<void>;
  fetcher: Fetcher;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  proxyEnabled: boolean;
  readCurrentNetworkProxyStatus: () => CurrentNetworkProxyStatus;
};

type BrowserHost = BrowserLoginActions & {
  canOpenAuthSurface: (site: 'linuxdo') => boolean;
  getWebViewPreparation: (site: 'linuxdo') => AuthSurfacePreparation | undefined;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
  notify: (message: string) => void;
};

type BrowserInputs = {
  login: {
    readonly current: CustomLoginState | null;
    readonly signal: AbortSignal;
    getActiveLogin: () => CustomLoginState['site'] | null;
  };
  optionsRef: RefObject<BrowserHost>;
  dispatch: (event: Parameters<typeof reduceCustomLoginState>[1]) => CustomLoginState | null;
  beginSession: (initial: CustomLoginState) => void;
  nextSessionId: () => string;
  nextAttemptId: () => string;
};

type Attempt = { sessionId: string; attemptId: string };
type LaunchFrom = Extract<CustomLoginState, { phase: 'custom_form' | 'browser_otp_wait' }>;
type Grant = {
  apiKey: string;
  // A blocked route can outlive the login. Only the key remains once revocation is due.
  owner?: { sessionId: string; redemption?: { otp: string; claimedAt: number } };
};
type End =
  | { reason: 'closed' | 'replaced' | 'restart' | 'rejected'; current: CustomLoginState }
  | { reason: 'checked'; sessionId: string; next: CustomLoginState | null }
  | { reason: 'unmounted' };

export function browserOtpNetworkIssue(status: CurrentNetworkProxyStatus) {
  if (status.blockMessage) return status.blockMessage;
  if (status.mode === 'doh') return '系统浏览器无法沿用应用内加密 DNS，请使用应用内登录。';
  if (status.mode !== 'system') return '系统浏览器无法使用应用内代理，暂不可用。';
  return status.applyKind === 'applied' || status.applyKind === 'disabled' ? '' : '网络设置尚未就绪，请稍后重试。';
}

// The login machine owns the phase. These resources survive a modal close, but not a controller teardown.
function createBrowserLogin(
  { login, optionsRef, dispatch, beginSession, nextSessionId, nextAttemptId }: BrowserInputs,
  returned: (attempt: Attempt) => void
) {
  const redirects = createKeyedSerialRunner<'linuxdo'>();
  const grants = new Map<string, Grant>();
  let starting: LaunchFrom | undefined;

  function redemption({ sessionId, attemptId }: Attempt) {
    const owner = grants.get(attemptId)?.owner;
    return owner?.sessionId === sessionId ? owner.redemption : undefined;
  }

  function flushDeferredRevokes() {
    if (!grants.size || browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus())) return;
    for (const [attemptId, grant] of grants) {
      if (grant.owner) continue;
      grants.delete(attemptId);
      void revokeDiscourseUserApiKey(grant.apiKey, optionsRef.current.fetcher);
    }
  }

  function cancelWaiting(current: CustomLoginState) {
    if (!awaitsBrowserOtpCallback(current)) return;
    const lifetime = login.signal;
    void cancelLinuxDoBrowserOtpAuth(current.attemptId).catch((error) => {
      if (!lifetime.aborted) optionsRef.current.notify(errorMessage(error));
    });
  }

  function finish(end: End) {
    // Unmount can precede a cold-start return. Only an explicit close or replacement cancels a waiting callback.
    if (end.reason === 'closed' || end.reason === 'replaced') cancelWaiting(end.current);
    const sessionId =
      end.reason === 'unmounted' ? undefined : end.reason === 'checked' ? end.sessionId : end.current.sessionId;
    const pending =
      end.reason === 'checked' &&
      (!end.next ||
        end.next.phase === 'confirmation_pending' ||
        end.next.phase === 'session_init' ||
        end.next.lastOutcome?.kind === 'ambiguous-baseline-account');
    for (const grant of grants.values()) {
      if (!grant.owner || (sessionId !== undefined && grant.owner.sessionId !== sessionId)) continue;
      if (pending) grant.owner.redemption = undefined;
      else grant.owner = undefined;
    }
    if (!pending) flushDeferredRevokes();
  }

  function handleDiscourseAuthRedirect(event: DiscourseAuthRedirectInput) {
    return redirects.run('linuxdo', async () => {
      const lifetime = login.signal;
      if (lifetime.aborted || !optionsRef.current.canOpenAuthSurface('linuxdo')) return;
      const current = login.current;
      const waiting = awaitsBrowserOtpCallback(current) ? current : null;
      if (login.getActiveLogin() && !waiting) return;

      let claimed;
      try {
        claimed = await claimDiscourseAuthRedirectCallback(event.url);
      } catch {
        if (!lifetime.aborted && login.current === current)
          optionsRef.current.notify('无法读取待完成的浏览器授权，请重新发起登录。');
        return;
      }
      if (claimed.status !== 'claimed') return;
      const latest = login.current;
      const stillOwnsClaim = waiting
        ? awaitsBrowserOtpCallback(latest) &&
          isCustomLoginAttemptCurrent(latest, waiting.sessionId, waiting.attemptId) &&
          waiting.attemptId === claimed.attemptId
        : latest === current;
      const { attemptId, apiKey, otp, claimedAt } = claimed;
      if (lifetime.aborted || !stillOwnsClaim || !optionsRef.current.canOpenAuthSurface('linuxdo')) {
        grants.set(attemptId, { apiKey });
        flushDeferredRevokes();
        return;
      }

      const sessionId = waiting?.sessionId ?? nextSessionId();
      grants.set(attemptId, { apiKey, owner: { sessionId, redemption: { otp, claimedAt } } });
      if (waiting) {
        dispatch({ type: 'browser-otp-claimed', sessionId, attemptId, restoredBaseline: claimed.initialBaseline });
      } else {
        beginSession(
          createCustomLoginState({
            sessionId,
            site: 'linuxdo',
            entryMode: 'cold-start-otp',
            attemptId,
            baseline: claimed.initialBaseline
          })
        );
      }
    });
  }

  const prepareBrowser: PrepareBrowserLogin = ({ sessionId, attemptId }, isCurrent) => {
    const ids = { sessionId, attemptId };
    function failClosed(message: string, fallbackToForm = false) {
      if (!isCurrent()) return;
      // Preparation itself may have failed. Wait for a usable route or an explicit end before draining.
      const grant = grants.get(attemptId);
      if (grant?.owner?.sessionId === sessionId) grant.owner = undefined;
      dispatch({ type: 'browser-otp-prepare-failed', ...ids, message, fallbackToForm });
    }

    const preparationPromise = optionsRef.current.getWebViewPreparation('linuxdo')?.promise ?? Promise.resolve();
    const barrierChain = preparationPromise.then(() =>
      isCurrent() ? optionsRef.current.prepareLinuxDoCookieResponseBarrier() : undefined
    );
    const proxyPreparation = Promise.resolve().then(optionsRef.current.ensureNetworkProxyReady);
    void Promise.all([proxyPreparation, barrierChain]).then(
      () => {
        if (!isCurrent()) return;

        // Read LIVE proxy status (never stale render-closure webViewBlockMessage!).
        const liveProxy = optionsRef.current.readCurrentNetworkProxyStatus();
        const preparation = optionsRef.current.getWebViewPreparation('linuxdo');
        if (preparation?.ready !== true) {
          return failClosed(preparation?.error || '登录会话交接尚未就绪，请关闭后重试。');
        }
        if (!redemption(ids)) return failClosed('浏览器授权凭据已清理，请重新发起登录。', true);
        if (liveProxy.blockMessage !== '') return failClosed(liveProxy.blockMessage, true);
        if (liveProxy.mode === 'doh') return failClosed(browserOtpNetworkIssue(liveProxy), true);
        if (liveProxy.mode === 'proxy') {
          return failClosed('已启用应用内代理，浏览器授权兑换已取消。请改用应用内 GitHub 登录或账号密码登录。', true);
        }
        dispatch({ type: 'browser-otp-prepare-ready', ...ids });
      },
      (error: unknown) => failClosed(errorMessage(error) || '登录准备未完成，请稍后重试。')
    );
  };

  async function launch(current: LaunchFrom) {
    if (starting === current) return;
    const issue = browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus());
    if (issue) {
      optionsRef.current.notify(issue);
      return;
    }
    starting = current;
    const lifetime = login.signal;
    const { sessionId, baseline } = current;
    if (current.phase === 'browser_otp_wait') {
      dispatch({ type: 'browser-otp-reopen-started', sessionId, attemptId: current.attemptId });
    }
    const isCurrent = () => {
      const latest = login.current;
      if (lifetime.aborted) return false;
      return current.phase === 'browser_otp_wait'
        ? latest?.phase === 'browser_otp_wait' &&
            latest.substage === 'reopening' &&
            isCustomLoginAttemptCurrent(latest, sessionId, current.attemptId)
        : latest === current;
    };
    const failAttempt = (message: string) => {
      if (!isCurrent()) return;
      if (current.phase === 'browser_otp_wait') dispatch({ type: 'browser-otp-cancel-wait', sessionId });
      optionsRef.current.notify(message);
    };
    let started;
    try {
      if (current.phase === 'browser_otp_wait') await cancelLinuxDoBrowserOtpAuth(current.attemptId);
      if (!isCurrent()) return;
      started = await startLinuxDoBrowserOtpAuth({ initialBaseline: baseline, isCurrent });
      // Until handoff, the original attempt still owns any failure, including cleanup.
      const launchIssue = browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus());
      if (!isCurrent() || launchIssue) {
        await cancelLinuxDoBrowserOtpAuth(started.attemptId);
        if (launchIssue) failAttempt(launchIssue);
        return;
      }
    } catch (error) {
      failAttempt('无法发起浏览器授权登录：' + errorMessage(error));
      return;
    } finally {
      if (starting === current) starting = undefined;
    }

    const next = dispatch(
      current.phase === 'browser_otp_wait'
        ? { type: 'browser-otp-reopen', sessionId, attemptId: current.attemptId, nextAttemptId: started.attemptId }
        : { type: 'start-browser-otp', sessionId, attemptId: started.attemptId, proxyEnabled: false }
    );
    if (!awaitsBrowserOtpCallback(next) || next.attemptId !== started.attemptId) {
      await cancelLinuxDoBrowserOtpAuth(started.attemptId);
      return;
    }
    const isWaiting = () =>
      !lifetime.aborted &&
      awaitsBrowserOtpCallback(login.current) &&
      login.current.sessionId === sessionId &&
      login.current.attemptId === started.attemptId;
    const openFn = optionsRef.current.openBrowserUrl ?? ((url: string) => WebBrowser.openBrowserAsync(url));
    try {
      await openFn(started.authUrl);
      if (isWaiting()) returned({ sessionId, attemptId: started.attemptId });
    } catch (error) {
      if (!isWaiting()) return;
      dispatch({
        type: 'browser-otp-cancel-wait',
        sessionId,
        notice: { tone: 'error', message: '无法打开外部浏览器：' + errorMessage(error) }
      });
      await cancelLinuxDoBrowserOtpAuth(started.attemptId);
    }
  }

  function runBrowserOtpLaunch(current: LaunchFrom) {
    void launch(current).catch(() => optionsRef.current.notify('无法清理浏览器授权，请重新打开登录页。'));
  }

  function onStartBrowserOtp() {
    const current = login.current;
    if (!current || current.phase !== 'custom_form' || current.site !== 'linuxdo') return;
    const liveProxy = optionsRef.current.readCurrentNetworkProxyStatus();
    if (optionsRef.current.proxyEnabled || liveProxy.mode === 'proxy') {
      dispatch({
        type: 'start-browser-otp',
        sessionId: current.sessionId,
        attemptId: nextAttemptId(),
        proxyEnabled: true
      });
      return;
    }
    Keyboard.dismiss();
    runBrowserOtpLaunch(current);
  }

  function onReopenBrowserOtp() {
    const current = login.current;
    if (awaitsBrowserOtpCallback(current)) runBrowserOtpLaunch(current);
  }

  function leaveWait(target: 'form' | 'github') {
    const current = login.current;
    if (current?.phase !== 'browser_otp_wait') return;
    const { sessionId } = current;
    if (target === 'github') Keyboard.dismiss();
    dispatch(
      target === 'github'
        ? { type: 'browser-otp-switch-github', sessionId, attemptId: nextAttemptId() }
        : { type: 'browser-otp-cancel-wait', sessionId, notice: null }
    );
    cancelWaiting(current);
  }

  function onContinueBrowserOtp() {
    const current = login.current;
    if (current?.phase !== 'session_init' || !current.resumeOtp || current.challengeVisible) return;
    const code = redemption(current);
    const { sessionId, attemptId } = current;
    if (!code || Date.now() - code.claimedAt >= BROWSER_OTP_LIFETIME_MS) {
      finish({ reason: 'rejected', current });
      dispatch({ type: 'session-init-failed', sessionId, attemptId, message: '浏览器授权已过期，请重新发起登录。' });
      return;
    }
    dispatch({ type: 'browser-otp-continue', sessionId, attemptId });
  }

  function redemptionRequest(state: Extract<CustomLoginState, { phase: 'browser_otp_redeem' }>) {
    const live = optionsRef.current.readCurrentNetworkProxyStatus();
    if (live.blockMessage || live.mode !== 'system' || !optionsRef.current.getWebViewPreparation('linuxdo')?.ready)
      return null;
    const code = redemption(state);
    if (!code) return null;
    return {
      site: 'linuxdo' as const,
      attemptId: state.attemptId,
      submitScript: buildLinuxDoOtpRedeemScript(state.attemptId, code.otp)
    };
  }

  function redemptionResult(
    current: Extract<CustomLoginState, { phase: 'browser_otp_redeem' }>,
    result: Stage2ResultMessage
  ) {
    const ids = { sessionId: current.sessionId, attemptId: current.attemptId };
    if (result.outcome === 'redirect-site-login' && result.reason === 'cf-challenge' && !result.writeSent) {
      dispatch({ ...ids, type: 'browser-otp-preflight-challenge' });
      return;
    }
    if (result.outcome === 'otp-redirected') {
      dispatch({ ...ids, type: 'browser-otp-redirected' });
    } else if (result.writeSent && result.outcome !== 'rejected') {
      dispatch({ ...ids, type: 'browser-otp-uncertain', reason: 'reason' in result ? result.reason : undefined });
    } else {
      finish({ reason: 'rejected', current });
      dispatch({
        ...ids,
        type: 'browser-otp-rejected',
        message: ('message' in result && result.message) || '浏览器授权未完成，请重新发起登录。'
      });
    }
  }

  return {
    finish,
    prepareBrowser,
    redemptionRequest,
    redemptionResult,
    flushDeferredRevokes,
    controls: {
      handleDiscourseAuthRedirect,
      onStartBrowserOtp,
      onReopenBrowserOtp,
      onCancelBrowserOtpWait: () => leaveWait('form'),
      onSwitchBrowserOtpToGitHub: () => leaveWait('github'),
      onContinueBrowserOtp
    }
  };
}

export function useLinuxDoBrowserLogin(
  inputs: BrowserInputs,
  state: CustomLoginState | null,
  appActive: boolean,
  networkIssue: string
) {
  const { login, dispatch } = inputs;
  const [returned, setReturned] = useState<Attempt>();
  const [browser] = useState(() => createBrowserLogin(inputs, setReturned));
  const wasActive = useRef(appActive);

  useEffect(() => {
    const { current } = login;
    if (!wasActive.current && appActive && current?.phase === 'browser_otp_wait')
      setReturned({ sessionId: current.sessionId, attemptId: current.attemptId });
    wasActive.current = appActive;
  }, [appActive, login]);

  // A reopen still waits on the old deadline until a new attempt is installed.
  const waiting =
    appActive &&
    state?.phase === 'browser_otp_wait' &&
    !state.fallbackVisible &&
    returned &&
    isCustomLoginAttemptCurrent(state, returned.sessionId, returned.attemptId)
      ? returned
      : undefined;
  const sessionId = waiting?.sessionId;
  const attemptId = waiting?.attemptId;
  useEffect(() => {
    if (!sessionId || !attemptId) return;
    const lifetime = login.signal;
    const timer = setTimeout(() => {
      if (!lifetime.aborted) dispatch({ type: 'browser-otp-foreground-timeout', sessionId, attemptId });
    }, BROWSER_OTP_FOREGROUND_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [sessionId, attemptId, login, dispatch]);

  useEffect(() => {
    if (!networkIssue) browser.flushDeferredRevokes();
  }, [browser, networkIssue]);

  return browser;
}
