import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Keyboard } from 'react-native';
import type { WebViewMessageEvent } from 'react-native-webview';
import type { UserIdentity } from '@/domain/forum/models';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { AuthSurfaceCloseReason, AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import {
  createCustomLoginState,
  createInitialAuthBaseline,
  getCustomLoginInlineProvider,
  reduceCustomLoginState,
  type CustomLoginNotice,
  type CustomLoginSite,
  type CustomLoginState,
  type DiscourseSecondFactorMethod,
  type Stage1CaptchaPayload,
  type YaohuoCaptchaEngine,
  canSubmitCustomLoginForm
} from '@/domain/session/customLoginMachine';
import { siteLoginView, useSiteLoginPage, type SiteLoginPageActions } from './useSiteLoginPage';
import type { LoginNavigationHandlers, LoginNavigationRequest } from '@/domain/session/loginNavigation';
import type { AccountReconcileResult, CredentialSite } from '@/domain/session/sessionContracts';
import type { AccountSessionSnapshot, SessionSite } from '@/domain/session/siteSessionState';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { useLoginSteps, type LoginCheckActions } from './useLoginSteps';
import { browserOtpNetworkIssue, useLinuxDoBrowserLogin, type BrowserLoginActions } from './useLinuxDoBrowserLogin';
import {
  buildLinuxDoCredentialSubmitScript,
  buildLinuxDoTwoFactorSubmitScript,
  buildNodeSeekCredentialSubmitScript,
  buildNodeSeekEmailScript,
  buildNodeSeekTwoFactorSubmitScript,
  buildYaohuoCredentialSubmitScript,
  isStage1CaptchaPayloadExpired,
  type Stage2ResultMessage
} from './customLoginScripts';
import {
  hasLinuxDoInitializationCookies,
  linuxDoSessionCheck,
  type LinuxDoLoginPage
} from './linuxDoLoginInitialization';
import { shouldOpenLinuxDoLoginWebViewUrl, shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';
import { parseLinuxDoWebViewMessage } from '@/sources/loginWebViewScripts';
import type { CredentialSummaries } from '@/platform/storage/credentialVault';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { AuthSurfacePreparation } from '@/domain/session/authSurfacePreparation';

export type CustomLoginStage2Request = {
  site: CustomLoginSite;
  attemptId: string;
  submitScript: string;
};

export type CustomLoginController = ReturnType<typeof useCustomLoginController>;

type FormCredential = {
  account: string;
  secret: string;
  fillGeneration?: number;
};

export type LoginWebViewDocument = {
  site: CustomLoginSite;
  sessionId: string;
  slot: 'stage1' | 'stage2' | 'sessionInit' | 'site-login';
};

function isLoginOpen(state: CustomLoginState | null) {
  return state !== null && state.phase !== 'cancelled' && state.phase !== 'confirmed';
}

function isActiveCustomLoginSession(target: CustomLoginState | null, sessionId: string): target is CustomLoginState {
  return target?.sessionId === sessionId && isLoginOpen(target);
}

function isSameLoginView(current: CustomLoginState | null, other: CustomLoginState | null) {
  return (
    current !== null &&
    other !== null &&
    current.sessionId === other.sessionId &&
    current.attemptId === other.attemptId &&
    current.phase === other.phase
  );
}

function loginBackEvent(state: CustomLoginState | null) {
  switch (state?.phase) {
    case 'captcha_popup_stage1':
      return 'captcha-popup-dismissed';
    case 'two_factor':
      return 'two-factor-back-to-form';
    case 'email_form':
      return 'email-back-to-form';
    case 'github_oauth':
      return 'github-oauth-back-to-form';
    case 'browser_otp_wait':
      return 'browser-otp-cancel-wait';
    case 'access_challenge':
      return state.continuation.kind === 'check' ? null : 'site-login-webview-back-to-form';
    case 'site_login_webview':
      return 'site-login-webview-back-to-form';
    default:
      return null;
  }
}

function isSessionInitializationPending(state: CustomLoginState): boolean {
  return (
    state.linuxDoInitialization === 'pending' ||
    (((state.phase === 'session_init' && !state.resumeOtp) ||
      (state.phase === 'confirmation_pending' && state.retryPhase === 'session_init')) &&
      !state.verificationChallengeHandled)
  );
}

type LoginPageObservation = LinuxDoLoginPage & { probeId: number; pendingCookieRead?: Promise<boolean> };

function sameLoginPageReport(previous: LoginPageObservation | null, next: LoginPageObservation) {
  return (
    previous?.probeId === next.probeId &&
    previous.documentKey === next.documentKey &&
    previous.pageStatus === next.pageStatus &&
    previous.hasSessionInitialization === next.hasSessionInitialization &&
    previous.hasChallengeMarker === next.hasChallengeMarker &&
    previous.hasInterstitial === next.hasInterstitial
  );
}

// The automatic check and a tap can overlap. Only share the read for this observation, never its settled result.
function checkLoginPageCookies(page: LoginPageObservation) {
  return (page.pendingCookieRead ??= hasLinuxDoInitializationCookies().finally(() => {
    page.pendingCookieRead = undefined;
  }));
}

function parseSessionInitProbeMessage({ nativeEvent }: WebViewMessageEvent, expectedProbe: number) {
  try {
    const message = parseLinuxDoWebViewMessage(JSON.parse(nativeEvent.data), nativeEvent.url);
    if (!expectedProbe || message?.probeId !== expectedProbe || !message.document) return null;
    return {
      page: { ...message.document, ...message.state, probeId: expectedProbe },
      userAgent: message.userAgent
    };
  } catch {
    return null;
  }
}

function isGitHubOAuthLandedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.origin !== LINUXDO_URL) return false;
    const pathname = parsed.pathname.toLowerCase();
    return !pathname.startsWith('/auth/github') && !pathname.startsWith('/login') && !pathname.startsWith('/session');
  } catch {
    return false;
  }
}

// Reconciliation and login callbacks may run before React renders the next screen.
// Publish the same session to both; on teardown only the original lifetime is cancelled.
export function createCustomLoginSession() {
  let current: CustomLoginState | null = null;
  let lifetime = new AbortController();
  const listeners = new Set<() => void>();
  return {
    get current() {
      return current;
    },
    get signal() {
      return lifetime.signal;
    },
    getActiveLogin: () => (!lifetime.signal.aborted && isLoginOpen(current) ? current.site : null),
    attach() {
      if (lifetime.signal.aborted) lifetime = new AbortController();
      return lifetime;
    },
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(next: CustomLoginState | null) {
      if (next === current) return;
      current = next;
      for (const listener of listeners) listener();
    }
  };
}

type UseCustomLoginControllerOptions = SiteLoginPageActions &
  LoginCheckActions &
  BrowserLoginActions & {
    login: ReturnType<typeof createCustomLoginSession>;
    appActive: boolean;
    authSurfaceBlockMessage: (site: SessionSite) => string;
    beginAuthSurfaceTicket: (surface: `${SessionSite}-login`) => AuthSurfaceTicket;
    canOpenAuthSurface: (site: SessionSite) => boolean;
    prepareNativeFill: (site: CredentialSite) => void;
    canPrepareCredentialFill: (site: CredentialSite) => boolean;
    clearCredentialLoginIntent: (site: CredentialSite, reason?: 'canceled' | 'storage_error') => void;
    commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
    commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
    credentialSummaries: CredentialSummaries;
    isSourceEnabled: (site: SessionSite) => boolean;
    fillNativeForm: (
      site: CredentialSite,
      onFill: (account: string, secret: string, generation: number) => void,
      isCurrent?: () => boolean
    ) => Promise<boolean>;
    finishAuthSurfaceTicket: (
      ticket: AuthSurfaceTicket,
      reason: AuthSurfaceCloseReason,
      options?: { parentTraceId?: string; untouchedLogin?: boolean }
    ) => Promise<AccountReconcileResult> | null;
    getWebViewPreparation: (site: SessionSite) => AuthSurfacePreparation | undefined;
    isNativeFillPending: (site: CredentialSite) => boolean;
    loginNavigation: LoginNavigationHandlers;
    nativeFillPendingSite: CredentialSite | null;
    onLinuxDoWebViewMountChange: (mounted: boolean) => void;
    prepareAuthSurfaceOpen: (surface: `${SessionSite}-login`) => void;
    readAccountSessionSnapshot: (site: SessionSite) => AccountSessionSnapshot;
    webViewBlockMessage: string;
  };

export function useCustomLoginController(options: UseCustomLoginControllerOptions) {
  const {
    appActive,
    authSurfaceBlockMessage,
    canOpenAuthSurface,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    credentialSummaries,
    loginNavigation,
    nativeFillPendingSite,
    proxyEnabled,
    readAccountSessionSnapshot,
    readCurrentNetworkProxyStatus,
    webViewBlockMessage
  } = options;
  const { login } = options;
  const state = useSyncExternalStore(login.subscribe, login.snapshot);
  const [credential, setCredential] = useState<FormCredential>({ account: '', secret: '' });
  const { account: accountValue, secret: secretValue } = credential;
  const [verificationCode, setVerificationCode] = useState('');
  const [stage1Mounted, setStage1Mounted] = useState(false);

  const sessionSeqRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const sessionInitPageRef = useRef<LoginPageObservation | null>(null);
  const forgetObservation = useCallback(() => {
    sessionInitPageRef.current = null;
  }, []);
  const [mountedDocuments] = useState(() => new Set<LoginWebViewDocument>());
  const surfaceOwner = useRef<{ sessionId: string; ticket: AuthSurfaceTicket; openedDocument: boolean } | null>(null);

  const optionsRef = useCommittedRef(options);

  const mountWebViewDocument = useCallback(
    (document: LoginWebViewDocument) => {
      mountedDocuments.add(document);
      if (document.slot !== 'stage1' && surfaceOwner.current?.sessionId === document.sessionId)
        surfaceOwner.current.openedDocument = true;
      const publish = () => {
        let hasStage1 = false;
        let hasLinuxDo = false;
        for (const { slot, site } of mountedDocuments) {
          hasStage1 ||= slot === 'stage1';
          hasLinuxDo ||= site === 'linuxdo';
          if (hasStage1 && hasLinuxDo) break;
        }
        setStage1Mounted(hasStage1);
        optionsRef.current.onLinuxDoWebViewMountChange(hasLinuxDo);
      };
      publish();
      return () => {
        if (mountedDocuments.delete(document)) publish();
      };
    },
    [mountedDocuments, optionsRef]
  );

  const resetFormFields = useCallback((includeAccount: boolean) => {
    setCredential(({ account }) => ({ account: includeAccount ? '' : account, secret: '' }));
    setVerificationCode('');
  }, []);

  const nextSessionId = useCallback(() => `custom-login-session-${++sessionSeqRef.current}`, []);
  const nextAttemptId = useCallback(() => `attempt_${Date.now().toString(36)}_${++attemptSeqRef.current}`, []);

  const cancelPendingFill = useCallback(
    (site: CredentialSite) => {
      if (optionsRef.current.isNativeFillPending(site)) optionsRef.current.clearCredentialLoginIntent(site);
    },
    [optionsRef]
  );

  const commitState = useCallback(
    (next: CustomLoginState | null) => {
      const previous = login.current;
      const sameView = isSameLoginView(previous, next);
      if (previous?.phase === 'custom_form' && !sameView) cancelPendingFill(previous.site);
      if (
        !sameView ||
        (previous?.phase === 'session_init' &&
          next?.phase === 'session_init' &&
          Boolean(previous.resumeOtp) !== Boolean(next.resumeOtp))
      ) {
        forgetObservation();
      }
      login.publish(next);
    },
    [cancelPendingFill, forgetObservation, login]
  );

  const dispatch = useCallback(
    (event: Parameters<typeof reduceCustomLoginState>[1]) => {
      const current = login.current;
      if (!current) return null;
      const next = reduceCustomLoginState(current, event);
      if (next === current) return current;
      commitState(next);
      return next;
    },
    [commitState, login]
  );

  const reportLinuxDoUnmounted = useCallback(() => {
    optionsRef.current.onLinuxDoWebViewMountChange(false);
  }, [optionsRef]);

  const fillCredential = useCallback(
    (site: CredentialSite, sessionId: string) => {
      void optionsRef.current.fillNativeForm(
        site,
        (account, secret, fillGeneration) => setCredential({ account, secret, fillGeneration }),
        () => !login.signal.aborted && login.current?.phase === 'custom_form' && login.current.sessionId === sessionId
      );
    },
    [login, optionsRef]
  );

  useEffect(() => {
    if (credential.fillGeneration !== undefined && login.current?.phase === 'custom_form') {
      optionsRef.current.notify('已填入保存的登录信息，请完成验证后手动登录。');
    }
  }, [credential.fillGeneration, login, optionsRef]);

  const beginSession = useCallback(
    (initial: CustomLoginState) => {
      resetFormFields(true);
      const surface = `${initial.site}-login` as const;
      optionsRef.current.prepareAuthSurfaceOpen(surface);
      surfaceOwner.current = {
        sessionId: initial.sessionId,
        ticket: optionsRef.current.beginAuthSurfaceTicket(surface),
        openedDocument: false
      };
      commitState(initial);
    },
    [commitState, optionsRef, resetFormFields]
  );

  // Render and submission both use the live route, including cold-start returns.
  const liveProxyStatus = readCurrentNetworkProxyStatus();
  const otpNetworkIssue = browserOtpNetworkIssue(liveProxyStatus);
  const browser = useLinuxDoBrowserLogin(
    { login, optionsRef, dispatch, beginSession, nextSessionId, nextAttemptId },
    state,
    appActive,
    otpNetworkIssue
  );

  useLayoutEffect(() => {
    const controller = login.attach();
    return () => {
      controller.abort();
      browser.finish({ reason: 'unmounted' });
      forgetObservation();
      reportLinuxDoUnmounted();
    };
  }, [browser, forgetObservation, login, reportLinuxDoUnmounted]);

  const finishLoginCheck = useCallback(
    (next: CustomLoginState | null, sessionId: string) => {
      const owner = surfaceOwner.current;
      if (owner?.sessionId !== sessionId) return;
      if (next?.phase === 'confirmed') {
        resetFormFields(false);
        const displayName = next.confirmedUser.displayName || next.confirmedUser.username;
        if (next.outcome.kind === 'confirmed-switch') {
          optionsRef.current.notify(`已切换为 ${displayName}，正在刷新该站数据`);
        } else if (next.outcome.kind === 'confirmed-reauth') {
          optionsRef.current.notify(`已确认当前账号 ${displayName}`);
        } else {
          optionsRef.current.notify(`已登录 ${displayName}`);
        }
        optionsRef.current.finishAuthSurfaceTicket(owner.ticket, 'authoritative-recovery');
      }
      // Revoke only after the confirmed identity and surface have been published.
      browser.finish({ reason: 'checked', next, sessionId });
    },
    [browser, optionsRef, resetFormFields]
  );

  const openCustomLogin = useCallback(
    (site: CustomLoginSite, fill = false, options?: { notice?: CustomLoginNotice | null; restart?: boolean }) => {
      if (login.signal.aborted || !canOpenAuthSurface(site)) return false;
      const prior = login.current;
      if (prior?.site === site && isLoginOpen(prior) && !options?.restart) {
        // A late route prompt must not replace credentials, verification or an in-flight submit.
        if (prior.phase !== 'preparing' || prior.entryMode !== 'fill' || fill) return true;
        if (prior.preparationError || optionsRef.current.getWebViewPreparation(site)?.error) return false;
      }
      if (!fill) optionsRef.current.clearCredentialLoginIntent(site);

      if (prior) browser.finish({ reason: 'replaced', current: prior });

      // Capture the original identity before reserving the login document.
      const baseline = createInitialAuthBaseline(readAccountSessionSnapshot(site));
      // Restarting an unfinished login keeps the site's WebView cookies.
      const linuxDoInitialization =
        site === 'linuxdo' && prior?.site === site && isLoginOpen(prior)
          ? isSessionInitializationPending(prior)
            ? 'pending'
            : prior.linuxDoInitialization
          : undefined;
      const sessionId = nextSessionId();
      const initialState = createCustomLoginState({
        sessionId,
        site,
        entryMode: fill ? 'fill' : 'account',
        baseline,
        notice: options?.notice ?? null,
        linuxDoInitialization
      });
      beginSession(initialState);
      if (fill) optionsRef.current.prepareNativeFill(site);

      const preparation = optionsRef.current.getWebViewPreparation(site);
      const isStillThisSession = () => !login.signal.aborted && isActiveCustomLoginSession(login.current, sessionId);

      const openPreparedLogin = () => {
        dispatch({ type: 'prepare-ready', sessionId });
        if (!fill) return;
        if (!optionsRef.current.canPrepareCredentialFill(site)) optionsRef.current.clearCredentialLoginIntent(site);
        else fillCredential(site, sessionId);
      };

      if (preparation?.ready && site !== 'linuxdo') {
        openPreparedLogin();
        return true;
      }

      // Register linux.do barrier preparation immediately so it supersedes any prior surface preparation
      // while still awaiting preparation.promise inside linuxDoCookies.prepare() before invoking native barrier.
      const linuxDoBarrierPromise =
        site === 'linuxdo' ? optionsRef.current.prepareLinuxDoCookieResponseBarrier() : Promise.resolve();

      void (async () => {
        if (preparation && !preparation.ready) {
          try {
            await preparation.promise;
          } catch {
            // The current preparation owns the failure notice and cancels only its own fill.
            return;
          }
        }
        if (!isStillThisSession() || optionsRef.current.getWebViewPreparation(site)?.error) return;
        if (site === 'linuxdo') {
          try {
            await linuxDoBarrierPromise;
          } catch {
            if (!isStillThisSession()) return;
            optionsRef.current.clearCredentialLoginIntent(site, 'storage_error');
            dispatch({
              type: 'prepare-failed',
              sessionId,
              message: '登录会话交接未完成，请关闭后重试。'
            });
            return;
          }
          if (!isStillThisSession()) return;
        }
        openPreparedLogin();
      })();

      return true;
    },
    [
      beginSession,
      browser,
      canOpenAuthSurface,
      dispatch,
      fillCredential,
      login,
      nextSessionId,
      optionsRef,
      readAccountSessionSnapshot
    ]
  );

  const closeCustomLogin = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button') => {
      const current = login.current;
      const owner = surfaceOwner.current;
      if (!current || owner?.sessionId !== current.sessionId) return;
      const { site, sessionId } = current;
      browser.finish({ reason: 'closed', current });
      const sessionInitializationPending = isSessionInitializationPending(current);
      resetFormFields(false);
      optionsRef.current.clearCredentialLoginIntent(site);
      if (isLoginOpen(current)) {
        const effectiveReason: AuthSurfaceCloseReason =
          site === 'linuxdo' &&
          sessionInitializationPending &&
          reason !== 'authoritative-recovery' &&
          reason !== 'source-disabled'
            ? 'initialization-incomplete'
            : reason;
        dispatch({ type: 'cancel', sessionId });
        optionsRef.current.finishAuthSurfaceTicket(owner.ticket, effectiveReason, {
          untouchedLogin:
            !owner.openedDocument &&
            (current.phase === 'custom_form' ||
              current.phase === 'email_form' ||
              current.phase === 'preparing' ||
              current.phase === 'captcha_popup_stage1')
        });
      }
    },
    [browser, dispatch, login, optionsRef, resetFormFields]
  );

  useLoginSteps({
    login,
    state,
    appActive,
    optionsRef,
    page: sessionInitPageRef,
    dispatch,
    prepareBrowser: browser.prepareBrowser,
    finishCheck: finishLoginCheck
  });

  // Capture the surface that produced each callback. A new form at the same site is a different owner.
  const displayedFields = useCommittedRef({ credential, verificationCode });
  const renderedAttempt = useCallback(() => {
    const current = login.current;
    if (
      !state ||
      !current ||
      !isSameLoginView(current, state) ||
      siteLoginView(current)?.document !== siteLoginView(state)?.document ||
      current.inlineCaptchaGeneration !== state.inlineCaptchaGeneration ||
      login.signal.aborted ||
      !optionsRef.current.isSourceEnabled(current.site)
    )
      return;
    return current;
  }, [login, optionsRef, state]);
  const formReady = () => {
    const current = renderedAttempt();
    if (current?.phase === 'custom_form') return current;
  };
  const editCredential = (field: 'account' | 'secret', value: string) => {
    const form = formReady();
    if (!form) return;
    cancelPendingFill(form.site);
    setCredential((previous) => {
      // Keep edits made in the same event batch together. A fill not yet displayed cannot supply the other field.
      const visiblePair = previous.fillGeneration === credential.fillGeneration ? previous : credential;
      return { ...visiblePair, [field]: value };
    });
  };
  const onSelectYaohuoEngine = (engine: YaohuoCaptchaEngine) => {
    const form = formReady();
    if (form?.site === 'yaohuo' && engine !== form.yaohuoEngine)
      dispatch({ type: 'select-yaohuo-engine', sessionId: form.sessionId, engine });
  };
  const onFillSavedCredential = () => {
    const form = formReady();
    if (form && !optionsRef.current.isNativeFillPending(form.site)) fillCredential(form.site, form.sessionId);
  };

  function clearInlineCaptcha(remount: boolean, message?: string) {
    const form = renderedAttempt();
    if (form?.phase !== 'custom_form' && form?.phase !== 'email_form') return;
    if (!getCustomLoginInlineProvider(form.site, form.yaohuoEngine)) return;
    dispatch({
      type: 'inline-captcha-invalidated',
      sessionId: form.sessionId,
      inlineGeneration: form.inlineCaptchaGeneration,
      remount,
      notice: message
        ? { tone: 'warning', source: 'captcha', message }
        : form.notice?.source === 'captcha'
          ? null
          : undefined
    });
  }
  const onInlineCaptchaReset = () => clearInlineCaptcha(true);
  const onStage1Expired = () => clearInlineCaptcha(true, '人机验证已过期，请重新完成验证。');
  const onStage1Close = useCallback(
    (_reason?: 'userDismiss') => {
      const current = renderedAttempt();
      if (current?.phase === 'captcha_popup_stage1')
        dispatch({ type: 'captcha-popup-dismissed', sessionId: current.sessionId, attemptId: current.attemptId });
    },
    [dispatch, renderedAttempt]
  );
  const onStage1Error = (message: string) => {
    const current = renderedAttempt();
    if (current?.phase === 'captcha_popup_stage1') {
      dispatch({
        type: 'captcha-popup-failed',
        sessionId: current.sessionId,
        attemptId: current.attemptId,
        message: message || '人机验证未能完成，请重试或切换其他方式。'
      });
    } else {
      // InlineTurnstile owns its recoverable error. A second form banner would outlive a widget retry.
      clearInlineCaptcha(false);
    }
  };
  const onStage1Token = (payload: Stage1CaptchaPayload) => {
    const current = renderedAttempt();
    if (!current || isStage1CaptchaPayloadExpired(payload)) return;
    const { sessionId } = current;
    if (
      (current.phase === 'custom_form' || current.phase === 'email_form') &&
      payload.provider === 'turnstile' &&
      getCustomLoginInlineProvider(current.site, current.yaohuoEngine)
    )
      dispatch({
        type: 'inline-captcha-ready',
        sessionId,
        inlineGeneration: current.inlineCaptchaGeneration,
        captcha: payload
      });
    if (current.phase === 'captcha_popup_stage1' && payload.provider === current.provider)
      dispatch({ type: 'captcha-popup-succeeded', sessionId, attemptId: current.attemptId, captchaPayload: payload });
  };

  const onSubmitForm = () => {
    const form = formReady();
    if (!form || displayedFields.current.credential !== credential || optionsRef.current.isNativeFillPending(form.site))
      return;
    const enteredAccount = accountValue.trim();
    if (!enteredAccount || !secretValue) return optionsRef.current.notify('请输入账号和密码。');
    if (form.inlineCaptcha && isStage1CaptchaPayloadExpired(form.inlineCaptcha)) {
      clearInlineCaptcha(true, '人机验证已过期，请重新完成验证后再点击登录。');
      return;
    }
    if (!canSubmitCustomLoginForm(form)) return;
    Keyboard.dismiss();
    dispatch({ type: 'submit-form', sessionId: form.sessionId, attemptId: nextAttemptId(), enteredAccount });
  };
  const onOpenEmailLogin = () => {
    const form = formReady();
    if (form?.site !== 'nodeseek') return;
    resetFormFields(false);
    dispatch({ type: 'open-email-login', sessionId: form.sessionId, enteredAccount: accountValue, now: Date.now() });
  };
  const onEmailChange = (enteredAccount: string) => {
    const form = renderedAttempt();
    if (form?.phase !== 'email_form' || form.enteredAccount === enteredAccount) return;
    setVerificationCode('');
    dispatch({ type: 'edit-email', sessionId: form.sessionId, enteredAccount });
  };
  const onSubmitEmail = (action: 'email-send' | 'email-login') => {
    const form = renderedAttempt();
    if (form?.phase !== 'email_form' || form !== state || displayedFields.current.verificationCode !== verificationCode)
      return;
    if (action === 'email-login' && !verificationCode.trim()) return;
    if (action === 'email-send' && form.inlineCaptcha && isStage1CaptchaPayloadExpired(form.inlineCaptcha)) {
      clearInlineCaptcha(true, '人机验证已过期，请重新验证后发送。');
      return;
    }
    const next = dispatch({
      type: 'submit-email',
      action,
      sessionId: form.sessionId,
      attemptId: nextAttemptId(),
      now: Date.now()
    });
    if (next?.phase === 'clean_submit_stage2' && next.submitKind === 'email-send') setVerificationCode('');
  };
  const onSelectTwoFactorMethod = (method: DiscourseSecondFactorMethod) => {
    const current = renderedAttempt();
    if (current?.phase === 'two_factor')
      dispatch({ type: 'select-two-factor-method', sessionId: current.sessionId, method });
  };
  const onSubmitTwoFactor = () => {
    const current = renderedAttempt();
    if (current?.phase !== 'two_factor' || displayedFields.current.verificationCode !== verificationCode) return;
    if (!verificationCode.trim()) return optionsRef.current.notify('请输入验证码。');
    Keyboard.dismiss();
    dispatch({ type: 'submit-two-factor', sessionId: current.sessionId, attemptId: nextAttemptId() });
  };

  const claimStage2Submission = (
    request: Pick<CustomLoginStage2Request, 'site' | 'attemptId'>
  ): boolean | 'already-sent' => {
    const current = renderedAttempt();
    if (
      !current ||
      (current.phase !== 'clean_submit_stage2' && current.phase !== 'browser_otp_redeem') ||
      current.site !== request.site ||
      current.attemptId !== request.attemptId
    )
      return false;
    if (current.submissionDispatched) return 'already-sent';
    const options = optionsRef.current;
    const live = options.readCurrentNetworkProxyStatus();
    if (!options.appActive || live.blockMessage) return false;
    if (current.phase === 'browser_otp_redeem' ? browserOtpNetworkIssue(live) : options.webViewBlockMessage)
      return false;
    if (
      current.phase === 'clean_submit_stage2' &&
      current.captchaPayload &&
      isStage1CaptchaPayloadExpired(current.captchaPayload)
    ) {
      dispatch({ type: 'stage2-captcha-expired', sessionId: current.sessionId, attemptId: current.attemptId });
      return false;
    }
    const result = dispatch({ type: 'stage2-dispatched', sessionId: current.sessionId, attemptId: current.attemptId });
    return !!(result && 'submissionDispatched' in result && result.submissionDispatched);
  };

  const onOpenGitHubPathA = useCallback(() => {
    const current = login.current;
    if (!current || current.site !== 'linuxdo') return;
    if (current.phase === 'browser_otp_wait') return browser.controls.onSwitchBrowserOtpToGitHub();
    if (current.phase !== 'custom_form') return;
    Keyboard.dismiss();
    dispatch({ type: 'start-github-oauth', sessionId: current.sessionId, attemptId: nextAttemptId() });
  }, [browser, dispatch, login, nextAttemptId]);

  const onOpenSiteLoginWebView = useCallback(() => {
    const current = renderedAttempt();
    if (
      !current ||
      (current.phase !== 'custom_form' && current.phase !== 'two_factor' && current.phase !== 'email_form')
    )
      return;
    setVerificationCode('');
    Keyboard.dismiss();
    dispatch({ type: 'open-site-login-webview', sessionId: current.sessionId, attemptId: nextAttemptId() });
  }, [dispatch, renderedAttempt, nextAttemptId]);

  const onConfirmAmbiguousAccount = useCallback(async () => {
    const current = renderedAttempt();
    if (
      !current ||
      (current.phase !== 'custom_form' && current.phase !== 'site_login_webview') ||
      current.lastOutcome?.kind !== 'ambiguous-baseline-account'
    )
      return;
    const needsSessionInit =
      current.site === 'linuxdo' &&
      (isSessionInitializationPending(current) || !(await hasLinuxDoInitializationCookies()));
    if (login.current !== current || login.signal.aborted) return;
    dispatch({
      type: 'confirm-ambiguous-account',
      sessionId: current.sessionId,
      attemptId: nextAttemptId(),
      needsSessionInit
    });
  }, [dispatch, login, renderedAttempt, nextAttemptId]);

  const onRetryAmbiguousAccount = useCallback(() => {
    const current = renderedAttempt();
    if (current?.phase !== 'custom_form' || current.lastOutcome?.kind !== 'ambiguous-baseline-account') return;
    browser.finish({ reason: 'restart', current });
    dispatch({ type: 'retry-ambiguous-account', sessionId: current.sessionId });
  }, [browser, dispatch, renderedAttempt]);

  const goBack = useCallback(() => {
    const current = login.current;
    if (!current) return;
    const type = loginBackEvent(current);
    if (!type) return;
    if (type === 'captcha-popup-dismissed') return onStage1Close();
    if (type === 'browser-otp-cancel-wait') return browser.controls.onCancelBrowserOtpWait();
    if (type === 'two-factor-back-to-form' || type === 'email-back-to-form' || current.phase === 'access_challenge')
      setVerificationCode('');
    dispatch({ type, sessionId: current.sessionId, notice: null });
  }, [browser, dispatch, login, onStage1Close]);

  const onStage2Result = useCallback(
    (result: Stage2ResultMessage) => {
      const current = renderedAttempt();
      if (!current || result.site !== current.site || result.attemptId !== current.attemptId) return;
      const { sessionId, site } = current;
      const { attemptId } = result;
      const ids = { sessionId, attemptId };
      if (current.phase === 'browser_otp_redeem') return browser.redemptionResult(current, result);
      if (current.phase !== 'clean_submit_stage2') return;
      const reject = (message: string) => {
        dispatch({ ...ids, type: 'stage2-rejected', receipt: { kind: 'rejected', site, message } });
      };
      const { enteredAccount } = current;
      if (current.submitKind === 'email-send') {
        if (result.outcome === 'redirect-site-login' && result.reason === 'cf-challenge') {
          dispatch({ ...ids, type: 'stage2-access-challenge', writeSent: result.writeSent });
        } else if (result.outcome === 'rejected' || !result.writeSent) {
          reject(result.outcome === 'rejected' ? result.message : '验证码请求尚未发送，请重试。');
        } else {
          dispatch({
            ...ids,
            type: 'stage2-email-delivery',
            delivery: result.outcome === 'email-code-sent' ? 'sent' : 'uncertain',
            now: Date.now()
          });
        }
        return;
      }
      if (result.outcome !== 'redirect-site-login') setVerificationCode('');
      switch (result.outcome) {
        case 'require-email':
          resetFormFields(false);
          dispatch({ ...ids, type: 'stage2-require-email', email: result.email });
          return;
        case 'redirect-site-login': {
          const { reason, message } = result;
          if (reason === 'cf-challenge') {
            const next = dispatch({
              ...ids,
              type: 'stage2-access-challenge',
              writeSent: result.writeSent,
              captchaUnused: result.captchaUnused
            });
            if (next?.phase !== 'access_challenge' || next.continuation.kind !== 'two-factor') setVerificationCode('');
            return;
          }
          setVerificationCode('');
          if (
            (site === 'nodeseek' && reason === 'yaohuo-risk') ||
            (site === 'yaohuo' && reason !== 'yaohuo-risk') ||
            site === 'linuxdo'
          )
            return;
          Keyboard.dismiss();
          const fallback = dispatch({ ...ids, type: 'stage2-redirect-site-login', message });
          if (reason === 'yaohuo-risk' && result.writeSent && fallback?.phase === 'site_login_webview')
            dispatch({ ...ids, type: 'site-login-webview-login-detected', needsSessionInit: false });
          return;
        }
        case 'require-2fa': {
          if (result.site === 'nodeseek') {
            dispatch({
              ...ids,
              type: 'stage2-require-2fa',
              challenge: { site: result.site, enteredAccount, otpSession: result.otpSession }
            });
            return;
          }
          const methods: DiscourseSecondFactorMethod[] = [];
          const unreported = result.totpEnabled === undefined && result.backupEnabled === undefined;
          if (unreported || result.totpEnabled) methods.push(1);
          if (unreported || result.backupEnabled) methods.push(2);
          dispatch({
            ...ids,
            type: 'stage2-require-2fa',
            challenge: {
              site: result.site,
              enteredAccount,
              reason: result.reason,
              hCaptchaTempExpiresAt: result.hCaptchaTempExpiresAt,
              availableMethods: methods,
              defaultMethod: methods[0]
            },
            notice: result.error ? { tone: 'error', message: result.error } : null
          });
          return;
        }
        case 'credential-submit':
          dispatch({
            ...ids,
            type: 'stage2-submit-completed',
            receipt: {
              kind: 'credential-submit',
              site,
              enteredAccount,
              username: result.username,
              userId: result.userId
            }
          });
          return;
        case 'discourse-session':
          dispatch({
            ...ids,
            type: 'stage2-discourse-session-ok',
            receipt: { kind: 'discourse-session', site: result.site, userId: result.userId, username: result.username }
          });
          return;
        case 'rejected':
          if (current.twoFactorChallenge?.site === 'nodeseek' && result.message === '验证码错误') {
            dispatch({
              ...ids,
              type: 'stage2-require-2fa',
              challenge: current.twoFactorChallenge,
              notice: { tone: 'error', message: result.message }
            });
          } else reject(result.message || '登录未通过，请检查账号和密码。');
          return;
        case 'uncertain':
          if (result.writeSent)
            dispatch({
              ...ids,
              type: 'stage2-submit-completed',
              receipt: { kind: 'uncertain', site, reason: result.reason }
            });
          else reject(result.message || '登录请求尚未发送，请重试。');
          return;
      }
    },
    [browser, dispatch, renderedAttempt, resetFormFields]
  );

  // Session init WebView callbacks (linux.do _rt)
  const onSessionInitMessage = useCallback(
    (event: WebViewMessageEvent, attemptId: string, probeId: number) => {
      const current = login.current;
      if (!current || current.phase !== 'session_init' || current.attemptId !== attemptId || current.site !== 'linuxdo')
        return;
      const parsed = parseSessionInitProbeMessage(event, probeId);
      if (!parsed) return;
      if (parsed.userAgent) commitLinuxDoWebViewUserAgent(parsed.userAgent);
      sessionInitPageRef.current = parsed.page;
      if (
        parsed.page.hasInterstitial ||
        (current.challengeVisible && parsed.page.hasChallengeMarker === false && parsed.page.pageStatus !== 'unknown')
      ) {
        dispatch({
          type: parsed.page.hasInterstitial ? 'session-init-challenge' : 'session-init-challenge-cleared',
          sessionId: current.sessionId,
          attemptId: current.attemptId
        });
      }
    },
    [commitLinuxDoWebViewUserAgent, dispatch, login]
  );

  const onSessionInitError = useCallback(
    (message: string, attemptId: string) => {
      const current = login.current;
      if (!current || current.phase !== 'session_init' || current.attemptId !== attemptId) return;
      if (current.resumeOtp) browser.finish({ reason: 'rejected', current });
      dispatch({
        type: 'session-init-failed',
        sessionId: current.sessionId,
        attemptId: current.attemptId,
        message: message || '网站登录初始化页面加载失败，请重试。'
      });
    },
    [browser, dispatch, login]
  );

  // Site login and GitHub OAuth callbacks
  const { currentSiteLogin, siteLoginBlockMessage, ...siteLoginPage } = useSiteLoginPage(
    state,
    renderedAttempt,
    optionsRef,
    dispatch,
    forgetObservation
  );

  const onSiteLoginWebViewCheckLogin = useCallback(async () => {
    const current = currentSiteLogin();
    if (!current) return;
    const page = sessionInitPageRef.current;
    let initialized = false;
    if (current.site === 'linuxdo' && page && linuxDoSessionCheck(page) === 'initialized') {
      initialized = await checkLoginPageCookies(page);
      if (!currentSiteLogin() || sessionInitPageRef.current !== page) return;
    }
    const { sessionId, attemptId } = current;
    if (current.phase === 'github_oauth') dispatch({ type: 'github-oauth-landed', sessionId, attemptId, initialized });
    else
      dispatch({
        type: 'site-login-webview-login-detected',
        sessionId,
        attemptId,
        needsSessionInit: current.site === 'linuxdo' && !initialized
      });
  }, [currentSiteLogin, dispatch]);

  const onSiteLoginWebViewMessage = useCallback(
    (event: WebViewMessageEvent, probeId: number) => {
      const current = currentSiteLogin();
      if (!current) return;
      if (current.site === 'linuxdo') {
        const parsed = parseSessionInitProbeMessage(event, probeId);
        if (!parsed) return;
        if (parsed.userAgent) commitLinuxDoWebViewUserAgent(parsed.userAgent);
        if (sameLoginPageReport(sessionInitPageRef.current, parsed.page)) return;
        sessionInitPageRef.current = parsed.page;
        if (parsed.page.hasChallengeMarker !== false) return;
        const evidence = {
          type: 'login-webview-session',
          sessionId: current.sessionId,
          attemptId: current.attemptId
        } as const;
        if (parsed.page.pageStatus === 'logged-out') {
          dispatch({ ...evidence, status: 'logged-out' });
          return;
        }
        if (parsed.page.pageStatus !== 'logged-in') return;

        const githubLanded = current.phase === 'github_oauth' && isGitHubOAuthLandedUrl(parsed.page.documentUrl);
        const siteLoginNeedsCheck =
          current.phase === 'site_login_webview' &&
          (current.baseline.status !== 'logged-in' ||
            current.baseline.identityTrust !== 'confirmed' ||
            Boolean(current.linuxDoInitialization));
        if (!githubLanded && !siteLoginNeedsCheck) return;
        dispatch({ ...evidence, status: 'initialization-pending' });
        if (githubLanded) {
          void onSiteLoginWebViewCheckLogin();
        } else if (linuxDoSessionCheck(parsed.page) === 'initialized') {
          void checkLoginPageCookies(parsed.page).then((initialized) => {
            if (initialized && sessionInitPageRef.current === parsed.page && currentSiteLogin()) {
              dispatch({ ...evidence, status: 'initialization-completed' });
            }
          });
        }
        return;
      }
      if (current.site === 'nodeseek' && shouldOpenLoginWebViewUrl(event.nativeEvent.url, ['nodeseek.com'])) {
        try {
          const parsed = JSON.parse(event.nativeEvent.data) as { type?: unknown; userAgent?: unknown };
          if (parsed?.type === 'nodeseek-login' && typeof parsed.userAgent === 'string') {
            const agent = sanitizeWebViewUserAgent(parsed.userAgent);
            if (agent) commitNodeSeekWebViewUserAgent(agent);
          }
        } catch {
          /* ignore non-JSON WebView messages */
        }
      }
    },
    [
      commitLinuxDoWebViewUserAgent,
      commitNodeSeekWebViewUserAgent,
      currentSiteLogin,
      dispatch,
      onSiteLoginWebViewCheckLogin
    ]
  );

  // Derived view values
  const visible = isLoginOpen(state);
  const site = state?.site ?? null;
  const effectiveProxyEnabled = liveProxyStatus.mode === 'proxy' || proxyEnabled;
  const liveProxyBlockMessage = liveProxyStatus.blockMessage;
  const effectiveWebViewBlockMessage =
    siteLoginBlockMessage ||
    (site
      ? (state?.phase === 'preparing' ? state.preparationError : '') ||
        liveProxyBlockMessage ||
        authSurfaceBlockMessage(site)
      : liveProxyBlockMessage || webViewBlockMessage);
  const inlineCaptchaNonce = state ? `${state.sessionId}_inline_${state.inlineCaptchaGeneration}` : '';
  const popupCaptchaNonce =
    state?.phase === 'captcha_popup_stage1' ? `${state.sessionId}_popup_${state.attemptId}` : '';

  const shouldMountInlineStage1 =
    (state?.phase === 'custom_form' || state?.phase === 'email_form') &&
    getCustomLoginInlineProvider(state.site, state.yaohuoEngine) !== null &&
    !effectiveWebViewBlockMessage;
  const shouldMountPopupStage1 = state?.phase === 'captcha_popup_stage1' && !effectiveWebViewBlockMessage;

  const stage2Interrupted = Boolean(
    effectiveWebViewBlockMessage || (state?.phase === 'browser_otp_redeem' && otpNetworkIssue)
  );
  useEffect(() => {
    const current = login.current;
    if (
      !stage2Interrupted ||
      !current ||
      (current.phase !== 'clean_submit_stage2' && current.phase !== 'browser_otp_redeem') ||
      current.sessionId !== state?.sessionId ||
      current.attemptId !== state.attemptId
    )
      return;
    onStage2Result({
      type: 'stage2-result',
      site: current.site,
      attemptId: current.attemptId,
      outcome: 'uncertain',
      writeSent: !!current.submissionDispatched,
      reason: 'network-error',
      message: current.submissionDispatched
        ? '登录提交已中断，正在核对账号状态。'
        : '登录请求尚未发送，请检查网络后重试。'
    });
  }, [stage2Interrupted, state, onStage2Result, login]);

  // Strict Stage 1 unmount -> Stage 2 mount guarantee:
  // stage2Request is null while stage1Mounted === true or while WebView is blocked.
  const stage2Request = useMemo<CustomLoginStage2Request | null>(() => {
    if (!visible || !state || stage1Mounted || effectiveWebViewBlockMessage) return null;
    if (state.phase === 'browser_otp_redeem') return browser.redemptionRequest(state);
    if (state.phase !== 'clean_submit_stage2') return null;

    const { site, attemptId, twoFactorChallenge, captchaPayload, yaohuoEngine } = state;
    let submitScript: string;
    if (state.submitKind === 'email-send' || state.submitKind === 'email-login') {
      submitScript = buildNodeSeekEmailScript(
        attemptId,
        state.enteredAccount,
        state.submitKind === 'email-send'
          ? { kind: state.submitKind, turnstileToken: state.captchaPayload.token }
          : { kind: state.submitKind, code: verificationCode.trim() }
      );
    } else if (state.submitKind === 'two-factor' && twoFactorChallenge) {
      const code = verificationCode.trim();
      if (site === 'linuxdo' && twoFactorChallenge.site === 'linuxdo') {
        submitScript = buildLinuxDoTwoFactorSubmitScript(
          attemptId,
          accountValue,
          secretValue,
          code,
          state.selectedSecondFactorMethod ?? 1
        );
      } else if (site === 'nodeseek' && twoFactorChallenge.site === 'nodeseek') {
        submitScript = buildNodeSeekTwoFactorSubmitScript(attemptId, twoFactorChallenge.otpSession, code);
      } else return null;
    } else if (!captchaPayload) return null;
    else if (site === 'linuxdo' && captchaPayload.provider === 'hcaptcha') {
      submitScript = buildLinuxDoCredentialSubmitScript(attemptId, accountValue, secretValue, captchaPayload.token);
    } else if (site === 'nodeseek' && captchaPayload.provider === 'turnstile') {
      submitScript = buildNodeSeekCredentialSubmitScript(attemptId, accountValue, secretValue, captchaPayload.token);
    } else if (site === 'yaohuo' && captchaPayload.provider !== 'hcaptcha') {
      submitScript = buildYaohuoCredentialSubmitScript(
        attemptId,
        accountValue,
        secretValue,
        yaohuoEngine,
        captchaPayload
      );
    } else return null;
    return { site, attemptId, submitScript };
  }, [
    accountValue,
    effectiveWebViewBlockMessage,
    browser,
    secretValue,
    stage1Mounted,
    state,
    verificationCode,
    visible
  ]);

  const sessionInitActive =
    state?.phase === 'session_init' && state.site === 'linuxdo' && !effectiveWebViewBlockMessage;

  const siteLoginWebViewNavigation = useCallback(
    (request: LoginNavigationRequest) => {
      const current = currentSiteLogin();
      if (!current) return false;
      if (current.site === 'linuxdo') {
        return loginNavigation.linuxdoOAuth
          ? loginNavigation.linuxdoOAuth(request)
          : shouldOpenLinuxDoLoginWebViewUrl(request.url, 'github-oauth');
      }
      return loginNavigation[current.site](request);
    },
    [currentSiteLogin, loginNavigation]
  );

  const credentialSaved = site ? credentialSummaries[site].hasCredential : false;
  const credentialFillBusy = Boolean(site && nativeFillPendingSite === site);

  const ambiguousAccountUser: UserIdentity | null =
    (state?.phase === 'custom_form' || state?.phase === 'site_login_webview') &&
    state.lastOutcome?.kind === 'ambiguous-baseline-account'
      ? state.lastOutcome.actualUser
      : null;

  return {
    visible,
    state,
    site,
    proxyEnabled: effectiveProxyEnabled,
    viaVpn: liveProxyStatus.networkType === 'vpn',
    webViewBlockMessage: effectiveWebViewBlockMessage,
    browserOtpBlockMessage: otpNetworkIssue,
    accountValue,
    secretValue,
    verificationCode,
    credentialSaved,
    credentialFillBusy,

    inlineCaptchaNonce,
    popupCaptchaNonce,
    shouldMountInlineStage1,
    shouldMountPopupStage1,
    claimStage2Submission,
    stage2Request,
    sessionInitActive,
    ...siteLoginPage,
    siteLoginWebViewNavigation,

    canGoBack: loginBackEvent(state) !== null,
    ambiguousAccountUser,
    openCustomLogin,
    ...browser.controls,
    closeCustomLogin,
    canDismiss: (scope: 'opening' | 'step') =>
      scope === 'opening'
        ? !!state && isActiveCustomLoginSession(login.current, state.sessionId)
        : isSameLoginView(login.current, state),
    onAccessChallengeContinue: () => {
      if (state?.phase !== 'access_challenge' || !isSameLoginView(login.current, state)) return;
      const next = state.continuation;
      const ids = { sessionId: state.sessionId, attemptId: state.attemptId };
      if (next.kind === 'restart' || next.kind === 'email') return goBack();
      if (next.kind === 'check') return dispatch({ type: 'check-after-challenge', ...ids });
      const expired =
        next.kind === 'submit'
          ? isStage1CaptchaPayloadExpired(next.payload)
          : !next.challenge.hCaptchaTempExpiresAt || Date.now() >= next.challenge.hCaptchaTempExpiresAt;
      if (expired) setVerificationCode('');
      dispatch({ type: 'continue-after-challenge', ...ids, nextAttemptId: nextAttemptId(), expired });
    },
    goBack,
    onAccountChange: (account: string) => editCredential('account', account),
    onSecretChange: (secret: string) => editCredential('secret', secret),
    onVerificationCodeChange: (value: string) => {
      const form = renderedAttempt();
      if (form?.phase === 'two_factor' || form?.phase === 'email_form') setVerificationCode(value);
    },
    onOpenEmailLogin,
    onEmailChange,
    onSubmitEmail,
    onSelectYaohuoEngine,
    onFillSavedCredential,
    onSubmitForm,
    onSelectTwoFactorMethod,
    onSubmitTwoFactor,
    onOpenGitHubPathA,
    onOpenSiteLoginWebView,
    onConfirmAmbiguousAccount,
    onRetryAmbiguousAccount,
    onInlineCaptchaReset,
    onStage1Token,
    onStage1Expired,
    onStage1Close,
    onStage1Error,

    onStage2Result,

    onSessionInitNavigation: () => {
      forgetObservation();
      const current = login.current;
      if (current?.phase === 'session_init' && current.resumeOtp)
        dispatch({ type: 'session-init-challenge', sessionId: current.sessionId, attemptId: current.attemptId });
    },
    onSessionInitChallenge: (attemptId: string) => {
      const current = login.current;
      if (current?.phase === 'session_init' && current.attemptId === attemptId)
        dispatch({ type: 'session-init-challenge', sessionId: current.sessionId, attemptId });
    },
    onPendingConfirmation: (action: 'retry-confirmation' | 'restart-login') => {
      const current = renderedAttempt();
      if (current?.phase === 'confirmation_pending' && current === state) {
        if (action === 'restart-login') {
          if (current.site === 'linuxdo') {
            if (!openCustomLogin('linuxdo', false, { restart: true })) browser.finish({ reason: 'restart', current });
            return;
          }
          browser.finish({ reason: 'restart', current });
        }
        dispatch({ type: action, sessionId: current.sessionId, attemptId: current.attemptId });
      }
    },
    onSessionInitMessage,
    onSessionInitError,
    onSiteLoginWebViewMessage,
    onSiteLoginWebViewCheckLogin,
    mountWebViewDocument
  };
}
