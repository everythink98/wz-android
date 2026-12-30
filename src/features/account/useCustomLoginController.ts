import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject
} from 'react';
import { Keyboard } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import type { WebViewMessageEvent } from 'react-native-webview';
import type { Source, UserIdentity } from '@/domain/forum/models';
import { LINUXDO_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type { AuthSurface, AuthSurfaceCloseReason, AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import {
  awaitsBrowserOtpCallback,
  createCustomLoginState,
  createInitialAuthBaseline,
  getCustomLoginInlineProvider,
  isCustomLoginAttemptCurrent,
  reduceCustomLoginState,
  type CustomLoginNotice,
  type CustomLoginSite,
  type CustomLoginState,
  type DiscourseSecondFactorMethod,
  type Stage1CaptchaPayload,
  type YaohuoCaptchaEngine,
  canSubmitCustomLoginForm
} from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from './loginFormAdapters';
import type { LoginNavigationHandlers, LoginNavigationRequest } from '@/domain/session/loginNavigation';
import type { AccountReconcileResult, CredentialSite } from '@/domain/session/sessionContracts';
import type { AccountSessionSnapshot, SessionSite } from '@/domain/session/siteSessionState';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import {
  buildLinuxDoCredentialSubmitScript,
  buildLinuxDoOtpRedeemScript,
  buildLinuxDoTwoFactorSubmitScript,
  buildNodeSeekCredentialSubmitScript,
  buildNodeSeekTwoFactorSubmitScript,
  buildYaohuoCredentialSubmitScript,
  isStage1CaptchaPayloadExpired,
  validateSameOriginRedirectUrl,
  type Stage2ResultMessage
} from './customLoginScripts';
import {
  cancelLinuxDoBrowserOtpAuth,
  claimDiscourseAuthRedirectCallback,
  revokeDiscourseUserApiKey,
  startLinuxDoBrowserOtpAuth
} from '@/sources/discourseUserApiAuth';
import { errorMessage } from '@/platform/network/errors';
import {
  hasLinuxDoInitializationCookies,
  linuxDoSessionCheck,
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from './linuxDoLoginInitialization';
import { shouldOpenLinuxDoLoginWebViewUrl, shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';
import { parseLinuxDoWebViewMessage } from '@/sources/loginWebViewScripts';
import type { Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { CredentialSummaries } from '@/platform/storage/credentialVault';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import type { AuthSurfacePreparation } from '@/domain/session/authSurfacePreparation';

const BROWSER_OTP_FOREGROUND_FALLBACK_MS = 1500;
const BROWSER_OTP_LIFETIME_MS = 10 * 60 * 1000;
const LINUXDO_CHALLENGE_LOGIN_URL = 'https://cdk.linux.do/login';

export type DiscourseAuthRedirectInput = {
  id: number;
  origin: 'cold' | 'warm';
  url: string;
};

export type CustomLoginStage2Request = {
  site: CustomLoginSite;
  attemptId: string;
  submitScript: string;
};

export type CustomLoginController = ReturnType<typeof useCustomLoginController>;

type InMemoryOtpSecrets = {
  sessionId: string;
  attemptId: string;
  otp: string;
  claimedAt: number;
};

type FormCredential = {
  account: string;
  secret: string;
  fillGeneration?: number;
};

type PendingRevokeSecret = {
  sessionId: string | null;
  phase: 'awaiting-outcome' | 'ready';
  apiKey: string;
};

function browserOtpNetworkIssue(status: CurrentNetworkProxyStatus) {
  if (status.blockMessage) return status.blockMessage;
  if (status.mode === 'doh') return '系统浏览器无法沿用应用内加密 DNS，请使用应用内登录。';
  if (status.mode !== 'system') return '系统浏览器无法使用应用内代理，暂不可用。';
  return status.applyKind === 'applied' || status.applyKind === 'disabled' ? '' : '网络设置尚未就绪，请稍后重试。';
}

type SiteLoginWebViewClear = {
  phase: 'clearing' | 'failed';
  sessionId: string;
  attemptId: string;
};

function currentLoginWebView(state: CustomLoginState | null, attemptId: string) {
  return state &&
    state.attemptId === attemptId &&
    (state.phase === 'site_login_webview' || state.phase === 'github_oauth')
    ? state
    : null;
}

function getSiteLoginWebViewClear(state: CustomLoginState | null, clear: SiteLoginWebViewClear | null) {
  return clear &&
    state?.phase === 'site_login_webview' &&
    isCustomLoginAttemptCurrent(state, clear.sessionId, clear.attemptId)
    ? clear
    : null;
}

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

function defaultSiteLoginUrl(site: CustomLoginSite, phase: CustomLoginState['phase'], targetUrl?: string): string {
  if (phase === 'github_oauth') return `${LINUXDO_URL}/auth/github`;
  return targetUrl ?? LOGIN_FORM_ADAPTERS[site].loginUrl;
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

export type CustomLoginCheck = {
  isCurrent(): boolean;
  accept(result: AccountReconcileResult): boolean;
};

type UseCustomLoginControllerOptions = {
  login: ReturnType<typeof createCustomLoginSession>;
  appActive: boolean;
  authSurfaceBlockMessage: (site: SessionSite) => string;
  beginAuthSurfaceTicket: (surface: `${SessionSite}-login`) => AuthSurfaceTicket;
  canOpenAuthSurface: (site: SessionSite) => boolean;
  prepareNativeFill: (site: CredentialSite) => void;
  canPrepareCredentialFill: (site: CredentialSite) => boolean;
  clearCredentialLoginIntent: (site: CredentialSite, reason?: 'canceled' | 'storage_error') => void;
  clearLoginState: (site: SessionSite, isAttemptCurrent: () => boolean) => Promise<boolean>;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
  credentialSummaries: CredentialSummaries;
  enabledSourcesRef: RefObject<readonly Source[]>;
  ensureNetworkProxyReady: () => Promise<void>;
  fetcher: Fetcher;
  fillNativeForm: (
    site: CredentialSite,
    onFill: (account: string, secret: string, generation: number) => void,
    isCurrent?: () => boolean
  ) => Promise<boolean>;
  finishAuthSurfaceTicket: (
    surface: AuthSurface,
    reason: AuthSurfaceCloseReason,
    options?: { parentTraceId?: string; untouchedLogin?: boolean }
  ) => Promise<AccountReconcileResult> | null;
  getWebViewPreparation: (site: SessionSite) => AuthSurfacePreparation | undefined;
  handoffLinuxDoCookies: (parentTraceId?: string) => Promise<void>;
  isNativeFillPending: (site: CredentialSite) => boolean;
  loginNavigation: LoginNavigationHandlers;
  nativeFillPendingSite: CredentialSite | null;
  notify: (message: string) => void;
  onConfirmedReauthentication: (site: SessionSite) => void;
  onLinuxDoWebViewMountChange: (mounted: boolean) => void;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  prepareAuthSurfaceOpen: (surface: `${SessionSite}-login`) => void;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
  proxyEnabled: boolean;
  readAccountSessionSnapshot: (site: SessionSite) => AccountSessionSnapshot;
  readCurrentNetworkProxyStatus: () => CurrentNetworkProxyStatus;
  reconcileAccountStatus: (site: SessionSite, check: CustomLoginCheck) => Promise<AccountReconcileResult>;
  webViewBlockMessage: string;
};

export function useCustomLoginController(options: UseCustomLoginControllerOptions) {
  const {
    appActive,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    canOpenAuthSurface,
    clearLoginState,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    credentialSummaries,
    enabledSourcesRef,
    loginNavigation,
    nativeFillPendingSite,
    prepareAuthSurfaceOpen,
    proxyEnabled,
    readAccountSessionSnapshot,
    readCurrentNetworkProxyStatus,
    webViewBlockMessage
  } = options;
  const { login } = options;
  const state = useSyncExternalStore(login.subscribe, login.snapshot);
  const [credential, setCredential] = useState<FormCredential>({ account: '', secret: '' });
  const { account: accountValue, secret: secretValue } = credential;
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [stage1Mounted, setStage1Mounted] = useState(false);
  const [siteLoginWebViewKey, setSiteLoginWebViewKey] = useState(0);
  const [siteLoginWebViewOverride, setSiteLoginWebViewOverride] = useState<{
    sessionId: string;
    attemptId: string;
    url: string;
  } | null>(null);
  const [siteLoginWebViewClear, setSiteLoginWebViewClear] = useState<SiteLoginWebViewClear | null>(null);
  const siteLoginWebViewClearRef = useRef<SiteLoginWebViewClear | null>(null);
  const commitSiteLoginWebViewClear = useCallback((clear: SiteLoginWebViewClear | null) => {
    siteLoginWebViewClearRef.current = clear;
    setSiteLoginWebViewClear(clear);
  }, []);
  const [browserReturnedFromExternal, setBrowserReturnedFromExternal] = useState(false);

  const sessionSeqRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const inMemoryOtpRef = useRef<InMemoryOtpSecrets | null>(null);
  const [pendingRevokes] = useState(() => new Map<string, PendingRevokeSecret>());
  const sessionInitPageRef = useRef<LoginPageObservation | null>(null);
  const [authRedirects] = useState(() => createKeyedSerialRunner<'linuxdo'>());
  const browserOtpLaunchRef = useRef<CustomLoginState | null>(null);
  const previousAppActiveRef = useRef(appActive);
  const [mountedDocuments] = useState(() => new Set<LoginWebViewDocument>());
  const lastSessionDocumentOwner = useRef<string | undefined>(undefined);

  const optionsRef = useCommittedRef(options);

  const mountWebViewDocument = useCallback(
    (document: LoginWebViewDocument) => {
      mountedDocuments.add(document);
      if (document.slot !== 'stage1' && login.current?.sessionId === document.sessionId)
        lastSessionDocumentOwner.current = document.sessionId;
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
    [login, mountedDocuments, optionsRef]
  );

  const clearInMemoryOtp = useCallback(() => {
    inMemoryOtpRef.current = null;
  }, []);

  const cancelBrowserOtpWait = useCallback(
    (attemptId: string) => {
      const lifetime = login.signal;
      void cancelLinuxDoBrowserOtpAuth(attemptId).catch((error) => {
        if (!lifetime.aborted) optionsRef.current.notify(errorMessage(error));
      });
    },
    [login, optionsRef]
  );

  const resetFormFields = useCallback((includeAccount: boolean) => {
    setBrowserReturnedFromExternal(false);
    setSiteLoginWebViewOverride(null);
    setCredential(({ account }) => ({ account: includeAccount ? '' : account, secret: '' }));
    setTwoFactorCode('');
  }, []);

  const prepareSiteLoginWebViewTransition = useCallback(() => {
    Keyboard.dismiss();
    setSiteLoginWebViewOverride(null);
    setSiteLoginWebViewKey((value) => value + 1);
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
      if (previous?.phase === 'custom_form' && !isSameLoginView(previous, next)) cancelPendingFill(previous.site);
      if (
        !isSameLoginView(previous, next) ||
        (previous?.phase === 'session_init' &&
          next?.phase === 'session_init' &&
          Boolean(previous.resumeOtp) !== Boolean(next.resumeOtp))
      ) {
        sessionInitPageRef.current = null;
      }
      login.publish(next);
    },
    [cancelPendingFill, login]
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

  const flushDeferredRevokes = useCallback(() => {
    if (browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus())) return;
    for (const [attemptId, pending] of pendingRevokes) {
      if (pending.phase !== 'ready') continue;
      pendingRevokes.delete(attemptId);
      void revokeDiscourseUserApiKey(pending.apiKey, optionsRef.current.fetcher);
    }
  }, [optionsRef, pendingRevokes]);

  const triggerBestEffortRevokeIfPresent = useCallback(
    (sessionId?: string) => {
      for (const pending of pendingRevokes.values()) {
        if (sessionId === undefined || pending.sessionId === sessionId) pending.phase = 'ready';
      }
      flushDeferredRevokes();
    },
    [flushDeferredRevokes, pendingRevokes]
  );

  useLayoutEffect(() => {
    const controller = login.attach();
    return () => {
      controller.abort();
      clearInMemoryOtp();
      triggerBestEffortRevokeIfPresent();
      sessionInitPageRef.current = null;
      reportLinuxDoUnmounted();
    };
  }, [clearInMemoryOtp, login, reportLinuxDoUnmounted, triggerBestEffortRevokeIfPresent]);

  const finalizeConfirmedSession = useCallback(
    (confirmedState: Extract<CustomLoginState, { phase: 'confirmed' }>) => {
      clearInMemoryOtp();
      setCredential(({ account }) => ({ account, secret: '' }));
      setTwoFactorCode('');
      const displayName = confirmedState.confirmedUser.displayName || confirmedState.confirmedUser.username;
      if (confirmedState.outcome.kind === 'confirmed-switch') {
        optionsRef.current.notify(`已切换为 ${displayName}，正在刷新该站数据`);
      } else if (confirmedState.outcome.kind === 'confirmed-reauth') {
        optionsRef.current.notify(`已确认当前账号 ${displayName}`);
      } else {
        optionsRef.current.notify(`已登录 ${displayName}`);
      }
      optionsRef.current.finishAuthSurfaceTicket(`${confirmedState.site}-login`, 'authoritative-recovery');
      // Independent best-effort soft revoke runs strictly AFTER authoritative confirmation and UI update.
      triggerBestEffortRevokeIfPresent(confirmedState.sessionId);
    },
    [clearInMemoryOtp, optionsRef, triggerBestEffortRevokeIfPresent]
  );

  const openCustomLogin = useCallback(
    (site: CustomLoginSite, fill = false, options?: { notice?: CustomLoginNotice | null; restart?: boolean }) => {
      if (login.signal.aborted || !canOpenAuthSurface(site)) return false;
      if (!enabledSourcesRef.current.includes(site)) return false;
      const prior = login.current;
      if (prior?.site === site && isLoginOpen(prior) && !options?.restart) {
        // A late route prompt must not replace credentials, verification or an in-flight submit.
        if (prior.phase !== 'preparing' || prior.entryMode !== 'fill' || fill) return true;
        if (prior.preparationError || optionsRef.current.getWebViewPreparation(site)?.error) return false;
      }
      if (!fill) optionsRef.current.clearCredentialLoginIntent(site);

      // Cancel any prior in-flight browser OTP attempt cleanly before starting a new session.
      if (awaitsBrowserOtpCallback(prior)) {
        cancelBrowserOtpWait(prior.attemptId);
      }
      clearInMemoryOtp();
      if (prior) triggerBestEffortRevokeIfPresent(prior.sessionId);
      resetFormFields(true);

      // Capture the original identity before reserving the login document.
      const baseline = createInitialAuthBaseline(readAccountSessionSnapshot(site));
      // Restarting an unfinished login keeps the site's WebView cookies.
      const linuxDoInitialization =
        site === 'linuxdo' && prior?.site === site && isLoginOpen(prior)
          ? isSessionInitializationPending(prior)
            ? 'pending'
            : prior.linuxDoInitialization
          : undefined;
      const surface = `${site}-login` as const;
      prepareAuthSurfaceOpen(surface);
      beginAuthSurfaceTicket(surface);

      const sessionId = nextSessionId();
      const initialState = createCustomLoginState({
        sessionId,
        site,
        entryMode: fill ? 'fill' : 'account',
        baseline,
        notice: options?.notice ?? null,
        linuxDoInitialization
      });
      commitState(initialState);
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
      beginAuthSurfaceTicket,
      canOpenAuthSurface,
      cancelBrowserOtpWait,
      clearInMemoryOtp,
      commitState,
      dispatch,
      enabledSourcesRef,
      fillCredential,
      login,
      nextSessionId,
      optionsRef,
      prepareAuthSurfaceOpen,
      readAccountSessionSnapshot,
      resetFormFields,
      triggerBestEffortRevokeIfPresent
    ]
  );

  const closeCustomLogin = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button') => {
      const current = login.current;
      if (!current) return;
      const { site, sessionId } = current;
      if (awaitsBrowserOtpCallback(current)) {
        cancelBrowserOtpWait(current.attemptId);
      }
      const sessionDocumentOpened = lastSessionDocumentOwner.current === sessionId;
      const sessionInitializationPending = isSessionInitializationPending(current);
      clearInMemoryOtp();
      triggerBestEffortRevokeIfPresent(sessionId);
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
        optionsRef.current.finishAuthSurfaceTicket(`${site}-login`, effectiveReason, {
          untouchedLogin:
            !sessionDocumentOpened &&
            (current.phase === 'custom_form' ||
              current.phase === 'preparing' ||
              current.phase === 'captcha_popup_stage1')
        });
      }
    },
    [
      cancelBrowserOtpWait,
      clearInMemoryOtp,
      dispatch,
      login,
      optionsRef,
      resetFormFields,
      triggerBestEffortRevokeIfPresent
    ]
  );

  const handleDiscourseAuthRedirect = useCallback(
    (event: DiscourseAuthRedirectInput) =>
      authRedirects.run('linuxdo', async () => {
        const lifetime = login.signal;
        if (lifetime.aborted || !canOpenAuthSurface('linuxdo') || !enabledSourcesRef.current.includes('linuxdo'))
          return;
        const current = login.current;
        const waiting = awaitsBrowserOtpCallback(current) ? current : null;
        if (isLoginOpen(current) && !waiting) return;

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
        if (
          lifetime.aborted ||
          !stillOwnsClaim ||
          !canOpenAuthSurface('linuxdo') ||
          !enabledSourcesRef.current.includes('linuxdo')
        ) {
          pendingRevokes.set(claimed.attemptId, {
            sessionId: null,
            phase: 'ready',
            apiKey: claimed.apiKey
          });
          flushDeferredRevokes();
          return;
        }

        const sessionId = waiting?.sessionId ?? nextSessionId();
        inMemoryOtpRef.current = {
          sessionId,
          attemptId: claimed.attemptId,
          otp: claimed.otp,
          claimedAt: claimed.claimedAt
        };
        pendingRevokes.set(claimed.attemptId, { sessionId, phase: 'awaiting-outcome', apiKey: claimed.apiKey });
        setBrowserReturnedFromExternal(false);
        if (waiting) {
          dispatch({
            type: 'browser-otp-claimed',
            sessionId,
            attemptId: claimed.attemptId,
            restoredBaseline: claimed.initialBaseline
          });
          return;
        }

        resetFormFields(true);
        prepareAuthSurfaceOpen('linuxdo-login');
        beginAuthSurfaceTicket('linuxdo-login');
        commitState(
          createCustomLoginState({
            sessionId,
            site: 'linuxdo',
            entryMode: 'cold-start-otp',
            attemptId: claimed.attemptId,
            baseline: claimed.initialBaseline
          })
        );
      }),
    [
      authRedirects,
      beginAuthSurfaceTicket,
      canOpenAuthSurface,
      commitState,
      dispatch,
      enabledSourcesRef,
      flushDeferredRevokes,
      login,
      nextSessionId,
      optionsRef,
      pendingRevokes,
      prepareAuthSurfaceOpen,
      resetFormFields
    ]
  );

  // Path B preparation gate: mounts 0 WebViews & fires 0 requests while awaiting
  // Promise.all([ensureNetworkProxyReady(), prepareLinuxDoCookieResponseBarrier()]),
  // then synchronously verifies live readCurrentNetworkProxyStatus() + getWebViewPreparation('linuxdo')?.ready
  // + (sessionId, attemptId) before allowing Stage 2 redemption.
  const otpPrepareKey = state?.phase === 'browser_otp_prepare' ? `${state.sessionId}:${state.attemptId}` : null;
  useEffect(() => {
    const current = login.current;
    if (!otpPrepareKey || !current || current.phase !== 'browser_otp_prepare') return;
    const { sessionId, attemptId } = current;
    const ids = { sessionId, attemptId };
    let cancelled = false;
    const isStillActive = (requirePreparePhase = false) => {
      const latest = login.current;
      return (
        !cancelled &&
        !login.signal.aborted &&
        latest !== null &&
        (!requirePreparePhase || latest.phase === 'browser_otp_prepare') &&
        isCustomLoginAttemptCurrent(latest, sessionId, attemptId)
      );
    };

    const failClosed = (message: string, fallbackToForm = false) => {
      if (!isStillActive()) return;
      clearInMemoryOtp();
      const pending = pendingRevokes.get(attemptId);
      if (pending?.sessionId === sessionId) pending.phase = 'ready';
      dispatch({ type: 'browser-otp-prepare-failed', ...ids, message, fallbackToForm });
    };

    const preparationPromise = optionsRef.current.getWebViewPreparation('linuxdo')?.promise ?? Promise.resolve();
    const barrierChain = preparationPromise.then(() =>
      isStillActive(true) ? optionsRef.current.prepareLinuxDoCookieResponseBarrier() : undefined
    );
    const proxyPreparation = Promise.resolve().then(optionsRef.current.ensureNetworkProxyReady);
    void Promise.all([proxyPreparation, barrierChain]).then(
      () => {
        if (!isStillActive()) return;

        // Read LIVE proxy status (never stale render-closure webViewBlockMessage!).
        const liveProxy = optionsRef.current.readCurrentNetworkProxyStatus();
        const preparation = optionsRef.current.getWebViewPreparation('linuxdo');
        const secretPresent =
          inMemoryOtpRef.current?.sessionId === sessionId && inMemoryOtpRef.current?.attemptId === attemptId;

        if (preparation?.ready !== true) {
          return failClosed(preparation?.error || '登录会话交接尚未就绪，请关闭后重试。');
        }
        if (!secretPresent) return failClosed('浏览器授权凭据已清理，请重新发起登录。', true);
        if (liveProxy.blockMessage !== '') return failClosed(liveProxy.blockMessage, true);
        if (liveProxy.mode === 'doh') return failClosed(browserOtpNetworkIssue(liveProxy), true);
        if (liveProxy.mode === 'proxy') {
          return failClosed('已启用应用内代理，浏览器授权兑换已取消。请改用应用内 GitHub 登录或账号密码登录。', true);
        }
        dispatch({ type: 'browser-otp-prepare-ready', ...ids });
      },
      (error: unknown) => failClosed(errorMessage(error) || '登录准备未完成，请稍后重试。')
    );

    return () => {
      cancelled = true;
    };
  }, [clearInMemoryOtp, dispatch, login, optionsRef, otpPrepareKey, pendingRevokes]);

  // Track app foreground return during browser_otp_wait to trigger the 1500ms coexistence fallback.
  useEffect(() => {
    const wasActive = previousAppActiveRef.current;
    previousAppActiveRef.current = appActive;
    if (!wasActive && appActive && login.current?.phase === 'browser_otp_wait') {
      setBrowserReturnedFromExternal(true);
    }
  }, [appActive, login]);

  const browserOtpWaitKey =
    state?.phase === 'browser_otp_wait' ? `${state.sessionId}:${state.attemptId}:${state.fallbackVisible}` : null;
  useEffect(() => {
    const current = login.current;
    if (
      !browserOtpWaitKey ||
      !current ||
      current.phase !== 'browser_otp_wait' ||
      current.fallbackVisible ||
      !appActive ||
      !browserReturnedFromExternal
    ) {
      return;
    }
    const { sessionId, attemptId } = current;
    const timer = setTimeout(() => {
      if (login.signal.aborted) return;
      const latest = login.current;
      if (
        !latest ||
        latest.phase !== 'browser_otp_wait' ||
        !isCustomLoginAttemptCurrent(latest, sessionId, attemptId)
      ) {
        return;
      }
      dispatch({
        type: 'browser-otp-foreground-timeout',
        sessionId,
        attemptId
      });
    }, BROWSER_OTP_FOREGROUND_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [appActive, browserOtpWaitKey, browserReturnedFromExternal, dispatch, login]);

  // linux.do post-login _rt initialization (REG-ACCOUNT-070).
  const sessionInitKey =
    state?.phase === 'session_init' && !state.challengeVisible && !state.resumeOtp
      ? `${state.sessionId}:${state.attemptId}`
      : null;
  useEffect(() => {
    const current = login.current;
    if (!sessionInitKey || !current || current.phase !== 'session_init') return;
    const { sessionId, attemptId } = current;
    let cancelled = false;

    const isStillCurrent = () =>
      !cancelled &&
      !login.signal.aborted &&
      login.current !== null &&
      login.current.phase === 'session_init' &&
      !login.current.challengeVisible &&
      isCustomLoginAttemptCurrent(login.current, sessionId, attemptId);

    void waitForLinuxDoLoginInitialization(() => sessionInitPageRef.current, isStillCurrent).then(
      (initialized) => {
        if (!isStillCurrent()) return;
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
        if (!isStillCurrent()) return;
        dispatch({
          type: 'session-init-failed',
          sessionId,
          attemptId,
          message: errorMessage(error) || '网站登录初始化超时，请稍后重试。'
        });
      }
    );

    return () => {
      cancelled = true;
    };
  }, [dispatch, login, sessionInitKey]);

  // Authoritative verification phase: handoff cookies -> read-only reconcileAccountStatus -> evaluateLoginOutcome.
  const verifyingKey = state?.phase === 'verifying' ? `${state.sessionId}:${state.attemptId}` : null;
  useLayoutEffect(() => {
    const current = login.current;
    if (
      current?.phase !== 'verifying' ||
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
  }, [appActive, verifyingKey, dispatch, login]);
  useEffect(() => {
    const current = login.current;
    if (!verifyingKey || !current || current.phase !== 'verifying') return;
    const { sessionId, attemptId, site } = current;
    let cancelled = false;

    const isStillCurrent = () =>
      !cancelled &&
      !login.signal.aborted &&
      login.current !== null &&
      login.current.phase === 'verifying' &&
      isCustomLoginAttemptCurrent(login.current, sessionId, attemptId);

    const verificationEvent = (reconciled: AccountReconcileResult) =>
      ({ type: 'verify-resolved', sessionId, attemptId, reconciled }) as const;

    void (async () => {
      let reconciled: AccountReconcileResult;
      try {
        if (site === 'linuxdo') {
          await optionsRef.current.handoffLinuxDoCookies();
          if (!isStillCurrent()) return;
        }
        reconciled = await optionsRef.current.reconcileAccountStatus(site, {
          isCurrent: isStillCurrent,
          accept: (result) => reduceCustomLoginState(current, verificationEvent(result)).phase === 'confirmed'
        });
      } catch (error) {
        reconciled = { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(site, error) };
      }
      const latest = login.current;
      if (!latest || !isStillCurrent()) return;
      const event = verificationEvent(reconciled);
      const nextPhase = reduceCustomLoginState(latest, event).phase;
      if (site === 'linuxdo' && nextPhase !== 'confirmed' && nextPhase !== 'confirmation_pending') {
        try {
          await optionsRef.current.prepareLinuxDoCookieResponseBarrier();
        } catch {
          if (isStillCurrent()) dispatch({ ...event, reopenError: '登录会话交接未完成，请重新检测或重新打开登录。' });
          return;
        }
      }
      if (!isStillCurrent()) return;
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
      if (next?.phase === 'confirmed') {
        // Identity changes already advance the session during reconciliation.
        if (next.outcome.kind === 'confirmed-reauth' && reconciled.status === 'same')
          optionsRef.current.onConfirmedReauthentication(site);
        finalizeConfirmedSession(next);
      } else {
        clearInMemoryOtp();
        if (
          next &&
          next.phase !== 'confirmation_pending' &&
          next.phase !== 'session_init' &&
          next.lastOutcome?.kind !== 'ambiguous-baseline-account'
        )
          triggerBestEffortRevokeIfPresent(sessionId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    clearInMemoryOtp,
    dispatch,
    finalizeConfirmedSession,
    login,
    optionsRef,
    triggerBestEffortRevokeIfPresent,
    verifyingKey
  ]);
  // Capture the surface that produced each callback. A new form at the same site is a different owner.
  const displayedFields = useCommittedRef({ credential, twoFactorCode });
  const renderedAttempt = useCallback(() => {
    const current = login.current;
    if (
      !state ||
      !current ||
      current.sessionId !== state.sessionId ||
      current.phase !== state.phase ||
      current.attemptId !== state.attemptId ||
      current.inlineCaptchaGeneration !== state.inlineCaptchaGeneration ||
      login.signal.aborted ||
      !optionsRef.current.enabledSourcesRef.current.includes(current.site)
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
    const form = formReady();
    if (!form || !getCustomLoginInlineProvider(form.site, form.yaohuoEngine)) return;
    dispatch({
      type: 'inline-captcha-invalidated',
      sessionId: form.sessionId,
      inlineGeneration: form.inlineCaptchaGeneration,
      remount,
      notice: message ? { tone: 'warning', source: 'captcha', message } : null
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
    } else clearInlineCaptcha(false, message || '人机验证加载异常，请重试或切换其他方式。');
  };
  const onStage1Token = (payload: Stage1CaptchaPayload) => {
    const current = renderedAttempt();
    if (!current || isStage1CaptchaPayloadExpired(payload)) return;
    const { sessionId } = current;
    if (
      current.phase === 'custom_form' &&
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
  const onSelectTwoFactorMethod = (method: DiscourseSecondFactorMethod) => {
    const current = renderedAttempt();
    if (current?.phase === 'two_factor')
      dispatch({ type: 'select-two-factor-method', sessionId: current.sessionId, method });
  };
  const onSubmitTwoFactor = () => {
    const current = renderedAttempt();
    if (current?.phase !== 'two_factor' || displayedFields.current.twoFactorCode !== twoFactorCode) return;
    if (!twoFactorCode.trim()) return optionsRef.current.notify('请输入验证码。');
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

  const launchBrowserOtpAttempt = useCallback(
    async (current: Extract<CustomLoginState, { phase: 'custom_form' | 'browser_otp_wait' }>) => {
      if (browserOtpLaunchRef.current === current) return;
      const issue = browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus());
      if (issue) {
        optionsRef.current.notify(issue);
        return;
      }
      browserOtpLaunchRef.current = current;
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
      } catch (error) {
        failAttempt('无法发起浏览器授权登录：' + errorMessage(error));
        return;
      } finally {
        if (browserOtpLaunchRef.current === current) browserOtpLaunchRef.current = null;
      }

      const cancelStarted = () => cancelLinuxDoBrowserOtpAuth(started.attemptId, { keyAlias: started.keyAlias });
      const launchIssue = browserOtpNetworkIssue(optionsRef.current.readCurrentNetworkProxyStatus());
      if (!isCurrent() || launchIssue) {
        await cancelStarted();
        if (launchIssue) failAttempt(launchIssue);
        return;
      }
      const next = dispatch(
        current.phase === 'browser_otp_wait'
          ? { type: 'browser-otp-reopen', sessionId, attemptId: current.attemptId, nextAttemptId: started.attemptId }
          : { type: 'start-browser-otp', sessionId, attemptId: started.attemptId, proxyEnabled: false }
      );
      if (!awaitsBrowserOtpCallback(next) || next.attemptId !== started.attemptId) {
        await cancelStarted();
        return;
      }
      setBrowserReturnedFromExternal(false);

      const isWaiting = () =>
        !lifetime.aborted &&
        awaitsBrowserOtpCallback(login.current) &&
        login.current.sessionId === sessionId &&
        login.current.attemptId === started.attemptId;
      const openFn = optionsRef.current.openBrowserUrl ?? ((url: string) => WebBrowser.openBrowserAsync(url));
      try {
        await openFn(started.authUrl);
        if (isWaiting()) setBrowserReturnedFromExternal(true);
      } catch (error) {
        if (!isWaiting()) return;
        dispatch({
          type: 'browser-otp-cancel-wait',
          sessionId,
          notice: { tone: 'error', message: '无法打开外部浏览器：' + errorMessage(error) }
        });
        await cancelStarted();
      }
    },
    [dispatch, login, optionsRef]
  );

  const runBrowserOtpLaunch = useCallback(
    (current: Extract<CustomLoginState, { phase: 'custom_form' | 'browser_otp_wait' }>) => {
      void launchBrowserOtpAttempt(current).catch(() =>
        optionsRef.current.notify('无法清理浏览器授权，请重新打开登录页。')
      );
    },
    [launchBrowserOtpAttempt, optionsRef]
  );

  const onStartBrowserOtp = useCallback(() => {
    const current = login.current;
    if (!current || current.phase !== 'custom_form' || current.site !== 'linuxdo') return;
    const liveProxy = optionsRef.current.readCurrentNetworkProxyStatus();
    if (proxyEnabled || liveProxy.mode === 'proxy') {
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
  }, [dispatch, login, nextAttemptId, optionsRef, proxyEnabled, runBrowserOtpLaunch]);

  const onReopenBrowserOtp = useCallback(() => {
    const current = login.current;
    if (awaitsBrowserOtpCallback(current)) runBrowserOtpLaunch(current);
  }, [login, runBrowserOtpLaunch]);

  const onCancelBrowserOtpWait = useCallback(() => {
    const current = login.current;
    if (!current || current.phase !== 'browser_otp_wait') return;
    if (awaitsBrowserOtpCallback(current)) cancelBrowserOtpWait(current.attemptId);
    setBrowserReturnedFromExternal(false);
    dispatch({ type: 'browser-otp-cancel-wait', sessionId: current.sessionId, notice: null });
  }, [cancelBrowserOtpWait, dispatch, login]);

  const onSwitchBrowserOtpToGitHub = useCallback(() => {
    const current = login.current;
    if (!current || current.phase !== 'browser_otp_wait') return;
    if (awaitsBrowserOtpCallback(current)) cancelBrowserOtpWait(current.attemptId);
    setBrowserReturnedFromExternal(false);
    prepareSiteLoginWebViewTransition();
    dispatch({ type: 'browser-otp-switch-github', sessionId: current.sessionId, attemptId: nextAttemptId() });
  }, [cancelBrowserOtpWait, dispatch, login, nextAttemptId, prepareSiteLoginWebViewTransition]);

  const onOpenGitHubPathA = useCallback(() => {
    const current = login.current;
    if (!current || current.site !== 'linuxdo') return;
    if (current.phase === 'browser_otp_wait') return onSwitchBrowserOtpToGitHub();
    if (current.phase !== 'custom_form') return;
    prepareSiteLoginWebViewTransition();
    dispatch({ type: 'start-github-oauth', sessionId: current.sessionId, attemptId: nextAttemptId() });
  }, [dispatch, login, nextAttemptId, onSwitchBrowserOtpToGitHub, prepareSiteLoginWebViewTransition]);

  const onOpenSiteLoginWebView = useCallback(() => {
    const current = login.current;
    if (!current || (current.phase !== 'custom_form' && current.phase !== 'two_factor')) return;
    prepareSiteLoginWebViewTransition();
    dispatch({ type: 'open-site-login-webview', sessionId: current.sessionId, attemptId: nextAttemptId() });
  }, [dispatch, login, nextAttemptId, prepareSiteLoginWebViewTransition]);

  const onConfirmAmbiguousAccount = useCallback(async () => {
    const current = login.current;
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
  }, [dispatch, login, nextAttemptId]);

  const onRetryAmbiguousAccount = useCallback(() => {
    const current = login.current;
    if (!current || current.phase !== 'custom_form') return;
    clearInMemoryOtp();
    triggerBestEffortRevokeIfPresent(current.sessionId);
    dispatch({ type: 'retry-ambiguous-account', sessionId: current.sessionId });
  }, [clearInMemoryOtp, dispatch, login, triggerBestEffortRevokeIfPresent]);

  const goBack = useCallback(() => {
    const current = login.current;
    if (!current) return;
    const type = loginBackEvent(current);
    if (!type) return;
    if (type === 'captcha-popup-dismissed') return onStage1Close();
    if (type === 'browser-otp-cancel-wait') return onCancelBrowserOtpWait();
    if (type === 'two-factor-back-to-form' || current.phase === 'access_challenge') setTwoFactorCode('');
    else setSiteLoginWebViewOverride(null);
    dispatch({ type, sessionId: current.sessionId, notice: null });
  }, [dispatch, login, onCancelBrowserOtpWait, onStage1Close]);

  const onStage2Result = useCallback(
    (result: Stage2ResultMessage) => {
      const current = renderedAttempt();
      if (!current || result.site !== current.site || result.attemptId !== current.attemptId) return;
      const { sessionId, site } = current;
      const { attemptId } = result;
      const ids = { sessionId, attemptId };
      if (current.phase === 'browser_otp_redeem') {
        if (result.outcome === 'redirect-site-login' && result.reason === 'cf-challenge' && !result.writeSent) {
          dispatch({ ...ids, type: 'browser-otp-preflight-challenge' });
          return;
        }
        if (result.outcome === 'otp-redirected') {
          dispatch({ ...ids, type: 'browser-otp-redirected' });
        } else if (result.writeSent && result.outcome !== 'rejected') {
          dispatch({ ...ids, type: 'browser-otp-uncertain', reason: 'reason' in result ? result.reason : undefined });
        } else {
          triggerBestEffortRevokeIfPresent(sessionId);
          clearInMemoryOtp();
          dispatch({
            ...ids,
            type: 'browser-otp-rejected',
            message: ('message' in result && result.message) || '浏览器授权未完成，请重新发起登录。'
          });
        }
        return;
      }
      if (current.phase !== 'clean_submit_stage2') return;
      const reject = (message: string) => {
        dispatch({ ...ids, type: 'stage2-rejected', receipt: { kind: 'rejected', site, message } });
      };
      const { enteredAccount } = current;
      if (result.outcome !== 'redirect-site-login') setTwoFactorCode('');
      switch (result.outcome) {
        case 'redirect-site-login': {
          const { reason, message } = result;
          if (reason === 'cf-challenge') {
            const next = dispatch({
              ...ids,
              type: 'stage2-access-challenge',
              writeSent: result.writeSent,
              captchaUnused: result.captchaUnused
            });
            if (next?.phase !== 'access_challenge' || next.continuation.kind !== 'two-factor') setTwoFactorCode('');
            return;
          }
          setTwoFactorCode('');
          if (
            (site === 'nodeseek' && reason === 'yaohuo-risk') ||
            (site === 'yaohuo' && reason !== 'yaohuo-risk') ||
            site === 'linuxdo'
          )
            return;
          const targetUrl =
            reason === 'nodeseek-email-signin'
              ? validateSameOriginRedirectUrl(site, result.targetUrl ?? '', '/emailSignIn.html')
              : undefined;
          if (targetUrl === null) return;
          prepareSiteLoginWebViewTransition();
          const fallback = dispatch({ ...ids, type: 'stage2-redirect-site-login', targetUrl, message });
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
    [clearInMemoryOtp, dispatch, prepareSiteLoginWebViewTransition, renderedAttempt, triggerBestEffortRevokeIfPresent]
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
      if (current.resumeOtp) {
        clearInMemoryOtp();
        triggerBestEffortRevokeIfPresent(current.sessionId);
      }
      dispatch({
        type: 'session-init-failed',
        sessionId: current.sessionId,
        attemptId: current.attemptId,
        message: message || '网站登录初始化页面加载失败，请重试。'
      });
    },
    [clearInMemoryOtp, dispatch, login, triggerBestEffortRevokeIfPresent]
  );

  const onContinueBrowserOtp = useCallback(() => {
    const current = login.current;
    if (current?.phase !== 'session_init' || !current.resumeOtp || current.challengeVisible) return;
    const otp = inMemoryOtpRef.current;
    if (
      otp?.sessionId !== current.sessionId ||
      otp.attemptId !== current.attemptId ||
      Date.now() - otp.claimedAt >= BROWSER_OTP_LIFETIME_MS
    ) {
      onSessionInitError('浏览器授权已过期，请重新发起登录。', current.attemptId);
      return;
    }
    dispatch({ type: 'browser-otp-continue', sessionId: current.sessionId, attemptId: current.attemptId });
  }, [dispatch, login, onSessionInitError]);

  // Site login and GitHub OAuth callbacks
  const onSiteLoginWebViewCheckLogin = useCallback(async () => {
    const current = login.current;
    if (!current || (current.phase !== 'site_login_webview' && current.phase !== 'github_oauth')) return;
    if (getSiteLoginWebViewClear(current, siteLoginWebViewClearRef.current)?.phase === 'clearing') return;
    const page = sessionInitPageRef.current;
    let initialized = false;
    if (current.site === 'linuxdo' && page && linuxDoSessionCheck(page) === 'initialized') {
      initialized = await checkLoginPageCookies(page);
      if (!isSameLoginView(login.current, current) || sessionInitPageRef.current !== page || login.signal.aborted)
        return;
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
  }, [dispatch, login]);

  const onSiteLoginWebViewMessage = useCallback(
    (event: WebViewMessageEvent, attemptId: string, probeId: number) => {
      const current = currentLoginWebView(login.current, attemptId);
      if (!current) return;
      if (current.site === 'linuxdo') {
        const parsed = parseSessionInitProbeMessage(event, probeId);
        if (!parsed) return;
        if (parsed.userAgent) commitLinuxDoWebViewUserAgent(parsed.userAgent);
        if (sameLoginPageReport(sessionInitPageRef.current, parsed.page)) return;
        sessionInitPageRef.current = parsed.page;
        if (parsed.page.hasChallengeMarker !== false) return;
        const evidence = { type: 'login-webview-session', sessionId: current.sessionId, attemptId } as const;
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
            if (initialized && sessionInitPageRef.current === parsed.page && !login.signal.aborted) {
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
    [commitLinuxDoWebViewUserAgent, commitNodeSeekWebViewUserAgent, dispatch, login, onSiteLoginWebViewCheckLogin]
  );

  const onSiteLoginWebViewClearLogin = useCallback(() => {
    const current = login.current;
    const owner = login.signal;
    if (
      owner.aborted ||
      current?.phase !== 'site_login_webview' ||
      getSiteLoginWebViewClear(current, siteLoginWebViewClearRef.current)?.phase === 'clearing'
    )
      return;
    const clear: SiteLoginWebViewClear = {
      phase: 'clearing',
      sessionId: current.sessionId,
      attemptId: current.attemptId
    };
    const isCurrent = () =>
      !owner.aborted && getSiteLoginWebViewClear(login.current, siteLoginWebViewClearRef.current) === clear;
    sessionInitPageRef.current = null;
    // Unmount the site login WebView first so linuxDoCookies.awaitUnmount() resolves before native cookie clear.
    commitSiteLoginWebViewClear(clear);
    void clearLoginState(current.site, isCurrent)
      .then((cleared) => {
        if (!isCurrent()) return;
        if (cleared) {
          dispatch({
            type: 'site-login-webview-login-cleared',
            sessionId: current.sessionId,
            attemptId: current.attemptId
          });
          setSiteLoginWebViewOverride(null);
          setSiteLoginWebViewKey((value) => value + 1);
          optionsRef.current.notify('已清除登录状态。');
        }
        commitSiteLoginWebViewClear(null);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        commitSiteLoginWebViewClear(current.site === 'linuxdo' ? { ...clear, phase: 'failed' } : null);
        optionsRef.current.notify(`清除登录失败：${errorMessage(error)}`);
      });
  }, [clearLoginState, commitSiteLoginWebViewClear, dispatch, login, optionsRef]);

  const onSiteLoginNavigation = useCallback(
    (attemptId: string, kind: 'initial-load' | 'navigation') => {
      const current = currentLoginWebView(login.current, attemptId);
      if (!current) return;
      sessionInitPageRef.current = null;
      if (kind === 'navigation') {
        dispatch({ type: 'login-webview-session', sessionId: current.sessionId, attemptId, status: 'navigated' });
      }
    },
    [dispatch, login]
  );

  const onSiteLoginWebViewRefresh = useCallback(() => {
    const current = login.current;
    if (current?.attemptId) onSiteLoginNavigation(current.attemptId, 'navigation');
    if (getSiteLoginWebViewClear(current, siteLoginWebViewClearRef.current)?.phase === 'failed') {
      commitSiteLoginWebViewClear(null);
    }
    setSiteLoginWebViewKey((value) => value + 1);
  }, [commitSiteLoginWebViewClear, login, onSiteLoginNavigation]);

  const onSiteLoginWebViewOpenSitePage = useCallback(() => {
    const current = login.current;
    if (!current || current.phase !== 'site_login_webview' || current.site === 'nodeseek') return;
    setSiteLoginWebViewOverride({
      sessionId: current.sessionId,
      attemptId: current.attemptId,
      url: current.site === 'linuxdo' ? LINUXDO_CHALLENGE_LOGIN_URL : `${YAOHUO_URL}/`
    });
    onSiteLoginWebViewRefresh();
  }, [login, onSiteLoginWebViewRefresh]);

  // Derived view values
  const visible = isLoginOpen(state);
  const site = state?.site ?? null;
  // Use live proxy status so slow-start OTP redemption never gets stuck on a stale render-closure blockMessage.
  const liveProxyStatus = readCurrentNetworkProxyStatus();
  const otpNetworkIssue = browserOtpNetworkIssue(liveProxyStatus);
  useEffect(() => {
    if (!otpNetworkIssue) flushDeferredRevokes();
  }, [flushDeferredRevokes, otpNetworkIssue]);
  const effectiveProxyEnabled = liveProxyStatus.mode === 'proxy' || proxyEnabled;
  const liveProxyBlockMessage = liveProxyStatus.blockMessage;
  const activeSiteLoginWebViewClear = getSiteLoginWebViewClear(state, siteLoginWebViewClear);
  const siteLoginWebViewClearing = activeSiteLoginWebViewClear?.phase === 'clearing';
  const effectiveWebViewBlockMessage = siteLoginWebViewClearing
    ? '正在清除登录状态…'
    : activeSiteLoginWebViewClear?.phase === 'failed'
      ? '登录清理未完成，请点击刷新重试或重新打开登录页。'
      : site
        ? (state?.phase === 'preparing' ? state.preparationError : '') ||
          liveProxyBlockMessage ||
          authSurfaceBlockMessage(site)
        : liveProxyBlockMessage || webViewBlockMessage;
  const inlineCaptchaNonce = state ? `${state.sessionId}_inline_${state.inlineCaptchaGeneration}` : '';
  const popupCaptchaNonce =
    state?.phase === 'captcha_popup_stage1' ? `${state.sessionId}_popup_${state.attemptId}` : '';

  const shouldMountInlineStage1 =
    state?.phase === 'custom_form' &&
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
    if (state.phase === 'browser_otp_redeem') {
      const liveProxy = optionsRef.current.readCurrentNetworkProxyStatus();
      const preparation = optionsRef.current.getWebViewPreparation('linuxdo');
      if (liveProxy.blockMessage !== '' || liveProxy.mode !== 'system' || preparation?.ready !== true) {
        return null;
      }
      const otpSecrets = inMemoryOtpRef.current;
      if (!otpSecrets || otpSecrets.sessionId !== state.sessionId || otpSecrets.attemptId !== state.attemptId) {
        return null;
      }
      return {
        site: 'linuxdo',
        attemptId: state.attemptId,
        submitScript: buildLinuxDoOtpRedeemScript(state.attemptId, otpSecrets.otp)
      };
    }
    if (state.phase !== 'clean_submit_stage2') return null;

    const { site, attemptId, twoFactorChallenge, captchaPayload, yaohuoEngine } = state;
    let submitScript: string;
    if (state.submitKind === 'two-factor' && twoFactorChallenge) {
      const code = twoFactorCode.trim();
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
    optionsRef,
    secretValue,
    stage1Mounted,
    state,
    twoFactorCode,
    visible
  ]);

  const sessionInitActive =
    state?.phase === 'session_init' && state.site === 'linuxdo' && !effectiveWebViewBlockMessage;

  const activeSiteLoginOverrideUrl =
    state?.phase === 'site_login_webview' &&
    siteLoginWebViewOverride &&
    siteLoginWebViewOverride.sessionId === state.sessionId &&
    siteLoginWebViewOverride.attemptId === state.attemptId
      ? siteLoginWebViewOverride.url
      : undefined;
  const siteLoginWebViewUrl = state
    ? defaultSiteLoginUrl(
        state.site,
        state.phase,
        activeSiteLoginOverrideUrl ?? (state.phase === 'site_login_webview' ? state.targetUrl : undefined)
      )
    : '';

  const siteLoginWebViewNavigation = useCallback(
    (request: LoginNavigationRequest) => {
      const current = login.current;
      if (!current) return false;
      if (current.site === 'linuxdo' && (current.phase === 'github_oauth' || current.phase === 'site_login_webview')) {
        return loginNavigation.linuxdoOAuth
          ? loginNavigation.linuxdoOAuth(request)
          : shouldOpenLinuxDoLoginWebViewUrl(request.url, 'github-oauth');
      }
      return loginNavigation[current.site](request);
    },
    [login, loginNavigation]
  );

  const credentialSaved = site ? credentialSummaries[site].hasCredential : false;
  const credentialFillBusy = Boolean(site && nativeFillPendingSite === site);

  const ambiguousAccountUser: UserIdentity | null =
    (state?.phase === 'custom_form' || state?.phase === 'site_login_webview') &&
    state.lastOutcome?.kind === 'ambiguous-baseline-account' &&
    state.lastOutcome.actualUser
      ? state.lastOutcome.actualUser
      : null;

  return {
    visible,
    state,
    site,
    proxyEnabled: effectiveProxyEnabled,
    webViewBlockMessage: effectiveWebViewBlockMessage,
    browserOtpBlockMessage: otpNetworkIssue,
    accountValue,
    secretValue,
    twoFactorCode,
    credentialSaved,
    credentialFillBusy,

    inlineCaptchaNonce,
    popupCaptchaNonce,
    shouldMountInlineStage1,
    shouldMountPopupStage1,
    claimStage2Submission,
    stage2Request,
    sessionInitActive,
    siteLoginWebViewUrl,
    siteLoginWebViewKey,
    siteLoginWebViewNavigation,
    siteLoginWebViewChecking: siteLoginWebViewClearing,

    canGoBack: loginBackEvent(state) !== null,
    ambiguousAccountUser,
    openCustomLogin,
    handleDiscourseAuthRedirect,
    closeCustomLogin,
    isCurrentView: () => isSameLoginView(login.current, state),
    onAccessChallengeContinue: () => {
      if (state?.phase !== 'access_challenge' || !isSameLoginView(login.current, state)) return;
      const next = state.continuation;
      const ids = { sessionId: state.sessionId, attemptId: state.attemptId };
      if (next.kind === 'restart') return goBack();
      if (next.kind === 'check') return dispatch({ type: 'check-after-challenge', ...ids });
      const expired =
        next.kind === 'submit'
          ? isStage1CaptchaPayloadExpired(next.payload)
          : !next.challenge.hCaptchaTempExpiresAt || Date.now() >= next.challenge.hCaptchaTempExpiresAt;
      if (expired) setTwoFactorCode('');
      dispatch({ type: 'continue-after-challenge', ...ids, nextAttemptId: nextAttemptId(), expired });
    },
    goBack,
    onAccountChange: (account: string) => editCredential('account', account),
    onSecretChange: (secret: string) => editCredential('secret', secret),
    onTwoFactorCodeChange: setTwoFactorCode,
    onSelectYaohuoEngine,
    onFillSavedCredential,
    onSubmitForm,
    onSelectTwoFactorMethod,
    onSubmitTwoFactor,
    onOpenGitHubPathA,
    onStartBrowserOtp,
    onReopenBrowserOtp,
    onCancelBrowserOtpWait,
    onSwitchBrowserOtpToGitHub,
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
      sessionInitPageRef.current = null;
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
      const current = login.current;
      if (current?.phase === 'confirmation_pending') {
        if (action === 'restart-login') {
          triggerBestEffortRevokeIfPresent(current.sessionId);
          if (current.site === 'linuxdo') {
            openCustomLogin('linuxdo', false, { restart: true });
            return;
          }
        }
        dispatch({ type: action, sessionId: current.sessionId, attemptId: current.attemptId });
      }
    },
    onSessionInitMessage,
    onContinueBrowserOtp,
    onSessionInitError,
    onSiteLoginWebViewMessage,
    onSiteLoginNavigation,
    onSiteLoginWebViewCheckLogin,
    onSiteLoginWebViewClearLogin,
    onSiteLoginWebViewOpenSitePage,
    onSiteLoginWebViewRefresh,
    mountWebViewDocument
  };
}
