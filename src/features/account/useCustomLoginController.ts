import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Keyboard } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import type { WebViewMessageEvent } from 'react-native-webview';
import type { Source, UserIdentity } from '@/domain/forum/models';
import { LINUXDO_URL, YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type {
  AuthSurface,
  AuthSurfaceCloseReason,
  AuthSurfaceHandoff,
  AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import {
  canSubmitCustomLoginForm,
  createCustomLoginState,
  createInitialAuthBaseline,
  getCustomLoginInlineProvider,
  getCustomLoginPopupProvider,
  getCustomLoginPrimaryButtonLabel,
  isCustomLoginAttemptCurrent,
  reduceCustomLoginState,
  type CustomLoginNotice,
  type CustomLoginSite,
  type CustomLoginState,
  type DiscourseSecondFactorMethod,
  type LinuxDoSecondFactorChallenge,
  type NodeSeekSecondFactorChallenge,
  type Stage1CaptchaPayload,
  type YaohuoCaptchaEngine
} from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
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
  isTrustedCustomLoginMessageOrigin,
  parseStage1BridgeMessage,
  parseStage2BridgeMessage,
  validateSameOriginRedirectUrl,
  type Stage2ResultMessage
} from '@/platform/network/customLoginScripts';
import {
  cancelLinuxDoBrowserOtpAuth,
  claimDiscourseAuthRedirectCallback,
  revokeDiscourseUserApiKey,
  startLinuxDoBrowserOtpAuth
} from '@/platform/network/discourseUserApiAuth';
import { errorMessage } from '@/platform/network/errors';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import {
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from '@/platform/network/linuxDoLoginInitialization';
import { shouldOpenLinuxDoLoginWebViewUrl, shouldOpenLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import type { Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { CredentialSummaries } from '@/platform/storage/credentialVault';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { AuthSurfacePreparation } from './authSurfacePreparation';

const BROWSER_OTP_FOREGROUND_FALLBACK_MS = 1500;
const BROWSER_OTP_LIFETIME_MS = 10 * 60 * 1000;
const LINUXDO_ORIGIN = 'https://linux.do';
const LINUXDO_CHALLENGE_LOGIN_URL = 'https://cdk.linux.do/login';

export type DiscourseAuthRedirectInput = {
  id: number;
  origin: 'cold' | 'warm';
  url: string;
};

export type CustomLoginStage2Request =
  | {
      kind: 'credentials';
      site: CustomLoginSite;
      attemptId: string;
      account: string;
      secret: string;
      captchaPayload: Stage1CaptchaPayload;
      yaohuoEngine: YaohuoCaptchaEngine;
      submitScript: string;
    }
  | {
      kind: 'two-factor';
      site: 'linuxdo';
      attemptId: string;
      account: string;
      secret: string;
      secondFactorCode: string;
      secondFactorMethod: DiscourseSecondFactorMethod;
      submitScript: string;
    }
  | {
      kind: 'two-factor';
      site: 'nodeseek';
      attemptId: string;
      otpSession: string;
      secondFactorCode: string;
      submitScript: string;
    }
  | {
      kind: 'otp';
      site: 'linuxdo';
      attemptId: string;
      otp: string;
      submitScript: string;
    };

export type CustomLoginController = ReturnType<typeof useCustomLoginController>;

type InMemoryOtpSecrets = {
  sessionId: string;
  attemptId: string;
  otp: string;
  claimedAt: number;
};

type PendingRevokeSecret = {
  sessionId: string | null;
  phase: 'awaiting-outcome' | 'ready';
  apiKey: string;
};

function browserOtpNetworkIssue(status: CurrentNetworkProxyStatus) {
  if (status.blockMessage) return status.blockMessage;
  if (status.mode !== 'system') return '系统浏览器无法使用应用内代理，暂不可用。';
  return status.applyKind === 'applied' || status.applyKind === 'disabled' ? '' : '网络设置尚未就绪，请稍后重试。';
}

type LegacyWebViewClear = {
  phase: 'clearing' | 'failed';
  sessionId: string;
  attemptId: string;
};

function getLegacyWebViewClear(state: CustomLoginState | null, clear: LegacyWebViewClear | null) {
  return clear &&
    state?.phase === 'legacy_webview' &&
    isCustomLoginAttemptCurrent(state, clear.sessionId, clear.attemptId)
    ? clear
    : null;
}

type CustomLoginWebViewMounts = {
  lastLinuxDoDocumentOwner?: string;
  stage1: boolean;
  stage2: boolean;
  sessionInit: boolean;
  legacy: boolean;
};

function isActiveCustomLoginSession(target: CustomLoginState | null, sessionId: string): target is CustomLoginState {
  return (
    target !== null && target.sessionId === sessionId && target.phase !== 'cancelled' && target.phase !== 'confirmed'
  );
}

function isSessionInitializationPending(state: CustomLoginState): boolean {
  return (
    state.linuxDoInitialization === 'pending' ||
    (((state.phase === 'session_init' && !state.resumeOtp) ||
      (state.phase === 'confirmation_pending' && state.retryPhase === 'session_init')) &&
      !state.verificationChallengeHandled)
  );
}

async function hasLinuxDoInitializationCookies(): Promise<boolean> {
  const cookies = await readManagedCookieHeader(LINUXDO_URL + '/');
  if (cookies.status !== 'ok') return false;
  const names = cookieNamesFromHeader(cookies.header);
  return names.includes('_t') && names.includes('_rt');
}

function defaultLegacyUrlForSite(site: CustomLoginSite, phase: CustomLoginState['phase'], targetUrl?: string): string {
  if (phase === 'github_oauth') return `${LINUXDO_URL}/auth/github`;
  return targetUrl ?? LOGIN_FORM_ADAPTERS[site].loginUrl;
}

function parseSessionInitProbeMessage(
  event: WebViewMessageEvent,
  expectedProbe: number
): {
  documentUrl: string;
  page: LinuxDoLoginPage;
  userAgent?: string;
} | null {
  try {
    const raw = JSON.parse(event.nativeEvent.data) as {
      type?: unknown;
      probeId?: unknown;
      documentKey?: unknown;
      status?: unknown;
      hasChallengeMarker?: unknown;
      hasInterstitial?: unknown;
      hasSessionInitialization?: unknown;
      userAgent?: unknown;
    };
    if (!raw || typeof raw !== 'object' || raw.type !== 'linuxdo-webview') return null;
    if (!expectedProbe || raw.probeId !== expectedProbe) return null;
    if (typeof raw.documentKey !== 'string' || !raw.documentKey) return null;
    const separator = raw.documentKey.lastIndexOf(':');
    if (separator <= 0) return null;
    const documentUrl = raw.documentKey.slice(0, separator);
    const documentClock = raw.documentKey.slice(separator + 1);
    const nativeUrl = String(event.nativeEvent.url || '');
    if (!documentUrl.startsWith(`${LINUXDO_ORIGIN}/`)) return null;
    if (nativeUrl !== LINUXDO_ORIGIN && nativeUrl !== `${LINUXDO_ORIGIN}/` && nativeUrl !== documentUrl) {
      return null;
    }
    const pageStatus =
      raw.status === 'logged-in' || raw.status === 'logged-out' || raw.status === 'unknown' ? raw.status : 'unknown';
    const userAgent = typeof raw.userAgent === 'string' ? sanitizeWebViewUserAgent(raw.userAgent) : undefined;
    return {
      documentUrl,
      page: {
        documentKey: raw.documentKey,
        documentInstance: `${LINUXDO_ORIGIN}:${documentClock}`,
        pageStatus,
        hasInterstitial: raw.hasInterstitial === true,
        hasChallengeMarker: typeof raw.hasChallengeMarker === 'boolean' ? raw.hasChallengeMarker : undefined,
        hasSessionInitialization:
          typeof raw.hasSessionInitialization === 'boolean' ? raw.hasSessionInitialization : undefined
      },
      ...(userAgent ? { userAgent } : {})
    };
  } catch {
    return null;
  }
}

function isGitHubOAuthLandedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.origin !== LINUXDO_ORIGIN) return false;
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.startsWith('/auth/github') || pathname.startsWith('/login') || pathname.startsWith('/session')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export type UseCustomLoginControllerOptions = {
  appActive: boolean;
  authSurfaceBlockMessage: (site: SessionSite) => string;
  beginAuthSurfaceTicket: (
    surface: AuthSurface,
    source: SessionSite,
    checkIdentity?: boolean,
    visible?: boolean
  ) => AuthSurfaceTicket;
  canOpenAuthSurface: () => boolean;
  canPrepareCredentialFill?: (site: CredentialSite) => boolean;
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
    onFill: (account: string, secret: string) => void,
    isCurrent?: () => boolean
  ) => Promise<boolean>;
  finishAuthSurfaceTicket: (
    surface: AuthSurface,
    reason: AuthSurfaceCloseReason,
    options?: AuthSurfaceHandoff & { parentTraceId?: string; untouchedLogin?: boolean }
  ) => Promise<AccountReconcileResult> | null;
  getWebViewPreparation: (site: SessionSite) => AuthSurfacePreparation | undefined;
  handoffLinuxDoCookies: (parentTraceId?: string) => Promise<void>;
  loginNavigation: Record<
    'linuxdo' | 'nodeimage' | 'nodeseek' | 'yaohuo',
    (request: LoginNavigationRequest) => boolean
  > & {
    linuxdoOAuth?: (request: LoginNavigationRequest) => boolean;
  };
  nativeFillPendingSite: CredentialSite | null;
  notify: (message: string) => void;
  onActiveSiteChange?: (site: SessionSite | null) => void;
  onLinuxDoWebViewMountChange: (mounted: boolean) => void;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  prepareAuthSurfaceOpen: (surface: AuthSurface) => void;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
  proxyEnabled: boolean;
  readAccountSessionSnapshot: (site: SessionSite) => AccountSessionSnapshot;
  readCurrentNetworkProxyStatus: () => CurrentNetworkProxyStatus;
  reconcileAccountStatus: (
    site: SessionSite,
    acceptLogin: (result: AccountReconcileResult) => boolean
  ) => Promise<AccountReconcileResult>;
  webViewBlockMessage: string;
};

export function useCustomLoginController({
  appActive,
  authSurfaceBlockMessage,
  beginAuthSurfaceTicket,
  canOpenAuthSurface,
  canPrepareCredentialFill,
  clearCredentialLoginIntent,
  clearLoginState,
  commitLinuxDoWebViewUserAgent,
  commitNodeSeekWebViewUserAgent,
  credentialSummaries,
  enabledSourcesRef,
  ensureNetworkProxyReady,
  fetcher,
  fillNativeForm,
  finishAuthSurfaceTicket,
  getWebViewPreparation,
  handoffLinuxDoCookies,
  loginNavigation,
  nativeFillPendingSite,
  notify,
  onActiveSiteChange,
  onLinuxDoWebViewMountChange,
  openBrowserUrl,
  prepareAuthSurfaceOpen,
  prepareLinuxDoCookieResponseBarrier,
  proxyEnabled,
  readAccountSessionSnapshot,
  readCurrentNetworkProxyStatus,
  reconcileAccountStatus,
  webViewBlockMessage
}: UseCustomLoginControllerOptions) {
  const [state, setState] = useState<CustomLoginState | null>(null);
  const stateRef = useRef<CustomLoginState | null>(null);
  const [accountValue, setAccountValue] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [stage1Mounted, setStage1Mounted] = useState(false);
  const [legacyWebViewKey, setLegacyWebViewKey] = useState(0);
  const [legacyWebViewOverride, setLegacyWebViewOverride] = useState<{
    sessionId: string;
    attemptId: string;
    url: string;
  } | null>(null);
  const [legacyWebViewClear, setLegacyWebViewClear] = useState<LegacyWebViewClear | null>(null);
  const legacyWebViewClearRef = useRef<LegacyWebViewClear | null>(null);
  const commitLegacyWebViewClear = useCallback((clear: LegacyWebViewClear | null) => {
    legacyWebViewClearRef.current = clear;
    setLegacyWebViewClear(clear);
  }, []);
  const [browserReturnedFromExternal, setBrowserReturnedFromExternal] = useState(false);

  const sessionSeqRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const inMemoryOtpRef = useRef<InMemoryOtpSecrets | null>(null);
  const pendingRevokes = useRef(new Map<string, PendingRevokeSecret>());
  const sessionInitPageRef = useRef<LinuxDoLoginPage | null>(null);
  const [authRedirects] = useState(() => createKeyedSerialRunner<'linuxdo'>());
  const browserOtpLaunchRef = useRef<CustomLoginState | null>(null);
  const previousAppActiveRef = useRef(appActive);
  const webViewMountsRef = useRef<CustomLoginWebViewMounts>({
    stage1: false,
    stage2: false,
    sessionInit: false,
    legacy: false
  });
  const lifetimeRef = useRef(new AbortController());

  const notifyRef = useCommittedRef(notify);
  const fetcherRef = useCommittedRef(fetcher);
  const readCurrentNetworkProxyStatusRef = useCommittedRef(readCurrentNetworkProxyStatus);
  const ensureNetworkProxyReadyRef = useCommittedRef(ensureNetworkProxyReady);
  const prepareLinuxDoCookieResponseBarrierRef = useCommittedRef(prepareLinuxDoCookieResponseBarrier);
  const getWebViewPreparationRef = useCommittedRef(getWebViewPreparation);
  const handoffLinuxDoCookiesRef = useCommittedRef(handoffLinuxDoCookies);
  const reconcileAccountStatusRef = useCommittedRef(reconcileAccountStatus);
  const finishAuthSurfaceTicketRef = useCommittedRef(finishAuthSurfaceTicket);
  const clearCredentialLoginIntentRef = useCommittedRef(clearCredentialLoginIntent);
  const onActiveSiteChangeRef = useCommittedRef(onActiveSiteChange);
  const onLinuxDoWebViewMountChangeRef = useCommittedRef(onLinuxDoWebViewMountChange);
  const fillNativeFormRef = useCommittedRef(fillNativeForm);
  const canPrepareCredentialFillRef = useCommittedRef(canPrepareCredentialFill);
  const openBrowserUrlRef = useCommittedRef(openBrowserUrl);

  const reportLinuxDoWebViewMount = useCallback(
    (slot: 'stage1' | 'stage2' | 'sessionInit' | 'legacy', mounted: boolean) => {
      const current = stateRef.current;
      const mounts = webViewMountsRef.current;
      const owner = mounted && current?.site === 'linuxdo' ? current.sessionId : undefined;
      mounts[slot] = owner !== undefined;
      if (owner && slot !== 'stage1') mounts.lastLinuxDoDocumentOwner = owner;
      onLinuxDoWebViewMountChangeRef.current(mounts.stage1 || mounts.stage2 || mounts.sessionInit || mounts.legacy);
    },
    [onLinuxDoWebViewMountChangeRef]
  );

  const clearInMemoryOtp = useCallback(() => {
    inMemoryOtpRef.current = null;
  }, []);

  const nextSessionId = useCallback(() => `custom-login-session-${++sessionSeqRef.current}`, []);
  const nextAttemptId = useCallback(() => `attempt_${Date.now().toString(36)}_${++attemptSeqRef.current}`, []);

  const commitState = useCallback(
    (next: CustomLoginState | null) => {
      const previous = stateRef.current;
      if (
        !previous ||
        !next ||
        previous.sessionId !== next.sessionId ||
        previous.attemptId !== next.attemptId ||
        previous.phase !== next.phase ||
        (previous.phase === 'session_init' &&
          next.phase === 'session_init' &&
          Boolean(previous.resumeOtp) !== Boolean(next.resumeOtp))
      ) {
        sessionInitPageRef.current = null;
      }
      stateRef.current = next;
      setState(next);
      onActiveSiteChangeRef.current?.(
        next && next.phase !== 'confirmed' && next.phase !== 'cancelled' ? next.site : null
      );
    },
    [onActiveSiteChangeRef]
  );

  const dispatch = useCallback(
    (event: Parameters<typeof reduceCustomLoginState>[1]) => {
      const current = stateRef.current;
      if (!current) return null;
      const next = reduceCustomLoginState(current, event);
      if (next === current) return current;
      commitState(next);
      return next;
    },
    [commitState]
  );

  const reportLinuxDoUnmounted = useCallback(() => {
    onActiveSiteChangeRef.current?.(null);
    onLinuxDoWebViewMountChangeRef.current(false);
  }, [onActiveSiteChangeRef, onLinuxDoWebViewMountChangeRef]);

  const handleNativeCredentialFill = useCallback((account: string, secret: string) => {
    // Fills inputs only; NEVER triggers submit!
    setAccountValue(account);
    setSecretValue(secret);
  }, []);

  const flushDeferredRevokes = useCallback(() => {
    if (browserOtpNetworkIssue(readCurrentNetworkProxyStatusRef.current())) return;
    for (const [attemptId, pending] of pendingRevokes.current) {
      if (pending.phase !== 'ready') continue;
      pendingRevokes.current.delete(attemptId);
      void revokeDiscourseUserApiKey(pending.apiKey, fetcherRef.current).then((revokeStatus) => {
        if (!pending.sessionId || lifetimeRef.current.signal.aborted || stateRef.current?.phase !== 'confirmed') return;
        dispatch({ type: 'otp-revoke-settled', sessionId: pending.sessionId, attemptId, revokeStatus });
      });
    }
  }, [dispatch, fetcherRef, readCurrentNetworkProxyStatusRef]);

  const triggerBestEffortRevokeIfPresent = useCallback(
    (sessionId?: string) => {
      for (const pending of pendingRevokes.current.values()) {
        if (sessionId === undefined || pending.sessionId === sessionId) pending.phase = 'ready';
      }
      flushDeferredRevokes();
    },
    [flushDeferredRevokes]
  );

  useLayoutEffect(() => {
    if (lifetimeRef.current.signal.aborted) {
      lifetimeRef.current = new AbortController();
    }
    const controller = lifetimeRef.current;
    return () => {
      controller.abort();
      clearInMemoryOtp();
      triggerBestEffortRevokeIfPresent();
      sessionInitPageRef.current = null;
      reportLinuxDoUnmounted();
    };
  }, [clearInMemoryOtp, reportLinuxDoUnmounted, triggerBestEffortRevokeIfPresent]);

  const finalizeConfirmedSession = useCallback(
    (confirmedState: Extract<CustomLoginState, { phase: 'confirmed' }>) => {
      clearInMemoryOtp();
      setSecretValue('');
      setTwoFactorCode('');
      const displayName = confirmedState.confirmedUser.displayName || confirmedState.confirmedUser.username;
      if (confirmedState.outcome.kind === 'confirmed-switch') {
        notifyRef.current(`已切换为 ${displayName}，正在刷新该站数据`);
      } else if (confirmedState.outcome.kind === 'confirmed-reauth') {
        notifyRef.current(`已确认当前账号 ${displayName}`);
      } else {
        notifyRef.current(`已登录 ${displayName}`);
      }
      finishAuthSurfaceTicketRef.current(`${confirmedState.site}-login`, 'authoritative-recovery');
      // Independent best-effort soft revoke runs strictly AFTER authoritative confirmation and UI update.
      triggerBestEffortRevokeIfPresent(confirmedState.sessionId);
    },
    [clearInMemoryOtp, finishAuthSurfaceTicketRef, notifyRef, triggerBestEffortRevokeIfPresent]
  );

  const openCustomLogin = useCallback(
    (site: CustomLoginSite, fill = false, options?: { notice?: CustomLoginNotice | null }) => {
      if (lifetimeRef.current.signal.aborted || !canOpenAuthSurface()) return false;
      if (!enabledSourcesRef.current.includes(site)) return false;
      if (!fill) clearCredentialLoginIntentRef.current(site);

      // Preserve an open failed handoff-preparation surface until the user explicitly closes it.
      const prior = stateRef.current;
      if (
        prior &&
        prior.site === site &&
        prior.phase === 'preparing' &&
        (prior.preparationError || getWebViewPreparationRef.current(site)?.error)
      ) {
        return false;
      }

      // Cancel any prior in-flight browser OTP attempt cleanly before starting a new session.
      if (prior && prior.phase === 'browser_otp_wait') {
        void cancelLinuxDoBrowserOtpAuth(prior.attemptId);
      }
      clearInMemoryOtp();
      if (prior) triggerBestEffortRevokeIfPresent(prior.sessionId);
      setBrowserReturnedFromExternal(false);
      setLegacyWebViewOverride(null);
      setAccountValue('');
      setSecretValue('');
      setTwoFactorCode('');
      setStage1Mounted(false);

      // CRITICAL: Freeze InitialAuthBaseline BEFORE beginAuthSurfaceTicket sets handoffPending=true!
      const baseline = createInitialAuthBaseline(readAccountSessionSnapshot(site));
      // Restarting an unfinished login keeps the site's WebView cookies.
      const linuxDoInitialization =
        site === 'linuxdo' && prior?.site === site && prior.phase !== 'cancelled' && prior.phase !== 'confirmed'
          ? isSessionInitializationPending(prior)
            ? 'pending'
            : prior.linuxDoInitialization
          : undefined;
      const surface = `${site}-login` as const;
      prepareAuthSurfaceOpen(surface);
      beginAuthSurfaceTicket(surface, site);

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

      const preparation = getWebViewPreparationRef.current(site);
      const isStillThisSession = () =>
        !lifetimeRef.current.signal.aborted && isActiveCustomLoginSession(stateRef.current, sessionId);

      const openPreparedLogin = () => {
        dispatch({ type: 'prepare-ready', sessionId, target: 'custom_form' });
        if (!fill) return;
        if (canPrepareCredentialFillRef.current?.(site) === false) clearCredentialLoginIntentRef.current(site);
        else void fillNativeFormRef.current(site, handleNativeCredentialFill, isStillThisSession);
      };

      if (preparation?.ready && site !== 'linuxdo') {
        openPreparedLogin();
        return true;
      }

      // Register linux.do barrier preparation immediately so it supersedes any prior surface preparation
      // while still awaiting preparation.promise inside linuxDoCookies.prepare() before invoking native barrier.
      const linuxDoBarrierPromise =
        site === 'linuxdo' ? prepareLinuxDoCookieResponseBarrierRef.current() : Promise.resolve();

      void (async () => {
        if (preparation && !preparation.ready) {
          try {
            await preparation.promise;
          } catch {
            // Stay in 'preparing' so UnifiedLoginModal renders ONE clean block notice and mounts 0 WebViews.
            if (isStillThisSession()) {
              clearCredentialLoginIntentRef.current(site, 'storage_error');
            }
            return;
          }
        }
        if (!isStillThisSession()) return;
        if (getWebViewPreparationRef.current(site)?.error) {
          clearCredentialLoginIntentRef.current(site, 'storage_error');
          return;
        }
        if (site === 'linuxdo') {
          try {
            await linuxDoBarrierPromise;
          } catch {
            if (!isStillThisSession()) return;
            clearCredentialLoginIntentRef.current(site, 'storage_error');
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
      canPrepareCredentialFillRef,
      clearCredentialLoginIntentRef,
      clearInMemoryOtp,
      triggerBestEffortRevokeIfPresent,
      commitState,
      dispatch,
      enabledSourcesRef,
      fillNativeFormRef,
      getWebViewPreparationRef,
      handleNativeCredentialFill,
      nextSessionId,
      prepareAuthSurfaceOpen,
      prepareLinuxDoCookieResponseBarrierRef,
      readAccountSessionSnapshot
    ]
  );

  const closeCustomLogin = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button') => {
      const current = stateRef.current;
      if (!current) return;
      const { site, sessionId } = current;
      if (current.phase === 'browser_otp_wait') {
        void cancelLinuxDoBrowserOtpAuth(current.attemptId);
      }
      const sessionDocumentOpened = webViewMountsRef.current.lastLinuxDoDocumentOwner === sessionId;
      const sessionInitializationPending = isSessionInitializationPending(current);
      clearInMemoryOtp();
      triggerBestEffortRevokeIfPresent(sessionId);
      setBrowserReturnedFromExternal(false);
      setLegacyWebViewOverride(null);
      setSecretValue('');
      setTwoFactorCode('');
      setStage1Mounted(false);
      clearCredentialLoginIntentRef.current(site);
      const alreadyClosed = current.phase === 'confirmed' || current.phase === 'cancelled';
      if (!alreadyClosed) {
        const effectiveReason: AuthSurfaceCloseReason =
          site === 'linuxdo' &&
          sessionInitializationPending &&
          reason !== 'authoritative-recovery' &&
          reason !== 'source-disabled'
            ? 'initialization-incomplete'
            : reason;
        dispatch({ type: 'cancel', sessionId, reason: effectiveReason });
        finishAuthSurfaceTicketRef.current(`${site}-login`, effectiveReason, {
          untouchedLogin: site === 'linuxdo' && !sessionDocumentOpened
        });
      }
    },
    [
      clearCredentialLoginIntentRef,
      clearInMemoryOtp,
      dispatch,
      finishAuthSurfaceTicketRef,
      triggerBestEffortRevokeIfPresent
    ]
  );

  const handleDiscourseAuthRedirect = useCallback(
    (event: DiscourseAuthRedirectInput) =>
      authRedirects.run('linuxdo', async () => {
        const lifetime = lifetimeRef.current.signal;
        if (lifetime.aborted || !canOpenAuthSurface() || !enabledSourcesRef.current.includes('linuxdo')) return;
        const current = stateRef.current;
        const waiting = current?.site === 'linuxdo' && current.phase === 'browser_otp_wait' ? current : null;
        if (current && current.phase !== 'confirmed' && current.phase !== 'cancelled' && !waiting) return;

        let claimed;
        try {
          claimed = await claimDiscourseAuthRedirectCallback(event.url);
        } catch {
          if (!lifetime.aborted && stateRef.current === current)
            notifyRef.current('无法读取待完成的浏览器授权，请重新发起登录。');
          return;
        }
        if (claimed.status !== 'claimed') return;
        const latest = stateRef.current;
        const stillOwnsClaim = waiting
          ? latest?.phase === 'browser_otp_wait' &&
            isCustomLoginAttemptCurrent(latest, waiting.sessionId, waiting.attemptId) &&
            waiting.attemptId === claimed.attemptId
          : latest === current;
        if (
          lifetime.aborted ||
          !stillOwnsClaim ||
          !canOpenAuthSurface() ||
          !enabledSourcesRef.current.includes('linuxdo')
        ) {
          pendingRevokes.current.set(claimed.attemptId, {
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
        pendingRevokes.current.set(claimed.attemptId, { sessionId, phase: 'awaiting-outcome', apiKey: claimed.apiKey });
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

        setLegacyWebViewOverride(null);
        setAccountValue('');
        setSecretValue('');
        setTwoFactorCode('');
        setStage1Mounted(false);
        prepareAuthSurfaceOpen('linuxdo-login');
        beginAuthSurfaceTicket('linuxdo-login', 'linuxdo');
        const state = createCustomLoginState({
          sessionId,
          site: 'linuxdo',
          entryMode: 'cold-start-otp',
          baseline: claimed.initialBaseline
        });
        commitState(
          reduceCustomLoginState(state, {
            type: 'prepare-ready',
            sessionId,
            target: 'browser_otp_prepare',
            attemptId: claimed.attemptId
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
      nextSessionId,
      notifyRef,
      prepareAuthSurfaceOpen
    ]
  );

  // Path B preparation gate: mounts 0 WebViews & fires 0 requests while awaiting
  // Promise.all([ensureNetworkProxyReady(), prepareLinuxDoCookieResponseBarrier()]),
  // then synchronously verifies live readCurrentNetworkProxyStatus() + getWebViewPreparation('linuxdo')?.ready
  // + (sessionId, attemptId) before allowing Stage 2 redemption.
  const otpPrepareKey = state?.phase === 'browser_otp_prepare' ? `${state.sessionId}:${state.attemptId}` : null;
  useEffect(() => {
    const current = stateRef.current;
    if (!otpPrepareKey || !current || current.phase !== 'browser_otp_prepare') return;
    const { sessionId, attemptId } = current;
    let cancelled = false;

    const failClosed = (message: string, fallbackToForm = false) => {
      if (cancelled || lifetimeRef.current.signal.aborted) return;
      const latest = stateRef.current;
      if (!latest || !isCustomLoginAttemptCurrent(latest, sessionId, attemptId)) return;
      clearInMemoryOtp();
      const pending = pendingRevokes.current.get(attemptId);
      if (pending?.sessionId === sessionId) pending.phase = 'ready';
      dispatch({
        type: 'browser-otp-prepare-failed',
        sessionId,
        attemptId,
        message,
        fallbackToForm
      });
    };

    const preparationPromise = getWebViewPreparationRef.current('linuxdo')?.promise ?? Promise.resolve();
    const barrierChain = preparationPromise.then(() => {
      if (cancelled || lifetimeRef.current.signal.aborted) return;
      const latest = stateRef.current;
      if (
        !latest ||
        latest.phase !== 'browser_otp_prepare' ||
        !isCustomLoginAttemptCurrent(latest, sessionId, attemptId)
      ) {
        return;
      }
      return prepareLinuxDoCookieResponseBarrierRef.current();
    });
    const proxyPreparation = Promise.resolve().then(ensureNetworkProxyReadyRef.current);
    void Promise.all([proxyPreparation, barrierChain]).then(
      () => {
        if (cancelled || lifetimeRef.current.signal.aborted) return;
        const latest = stateRef.current;
        if (!latest || !isCustomLoginAttemptCurrent(latest, sessionId, attemptId)) return;

        // Read LIVE proxy status (never stale render-closure webViewBlockMessage!).
        const liveProxy = readCurrentNetworkProxyStatusRef.current();
        const preparation = getWebViewPreparationRef.current('linuxdo');
        const secretPresent =
          inMemoryOtpRef.current?.sessionId === sessionId && inMemoryOtpRef.current?.attemptId === attemptId;

        if (preparation?.ready !== true) {
          failClosed(preparation?.error || '登录会话交接尚未就绪，请关闭后重试。');
          return;
        }
        if (!secretPresent) {
          failClosed('浏览器授权凭据已清理，请重新发起登录。', true);
          return;
        }
        if (liveProxy.blockMessage !== '') {
          failClosed(liveProxy.blockMessage, true);
          return;
        }
        if (liveProxy.mode !== 'system') {
          failClosed('已启用应用内代理，浏览器授权兑换已取消。请改用应用内 GitHub 登录或账号密码登录。', true);
          return;
        }

        dispatch({
          type: 'browser-otp-prepare-ready',
          sessionId,
          attemptId
        });
      },
      (error: unknown) => {
        failClosed(errorMessage(error) || '登录准备未完成，请稍后重试。');
      }
    );

    return () => {
      cancelled = true;
    };
  }, [
    clearInMemoryOtp,
    dispatch,
    ensureNetworkProxyReadyRef,
    getWebViewPreparationRef,
    otpPrepareKey,
    prepareLinuxDoCookieResponseBarrierRef,
    readCurrentNetworkProxyStatusRef
  ]);

  // Track app foreground return during browser_otp_wait to trigger the 1500ms coexistence fallback.
  useEffect(() => {
    const wasActive = previousAppActiveRef.current;
    previousAppActiveRef.current = appActive;
    if (!wasActive && appActive && stateRef.current?.phase === 'browser_otp_wait') {
      setBrowserReturnedFromExternal(true);
    }
  }, [appActive]);

  const browserOtpWaitKey =
    state?.phase === 'browser_otp_wait' ? `${state.sessionId}:${state.attemptId}:${state.fallbackVisible}` : null;
  useEffect(() => {
    const current = stateRef.current;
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
      if (lifetimeRef.current.signal.aborted) return;
      const latest = stateRef.current;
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
  }, [appActive, browserOtpWaitKey, browserReturnedFromExternal, dispatch]);

  // linux.do post-login _rt initialization (REG-ACCOUNT-070).
  const sessionInitKey =
    state?.phase === 'session_init' && !state.challengeVisible && !state.resumeOtp
      ? `${state.sessionId}:${state.attemptId}`
      : null;
  useEffect(() => {
    const current = stateRef.current;
    if (!sessionInitKey || !current || current.phase !== 'session_init') return;
    const { sessionId, attemptId } = current;
    let cancelled = false;

    const isStillCurrent = () =>
      !cancelled &&
      !lifetimeRef.current.signal.aborted &&
      stateRef.current !== null &&
      stateRef.current.phase === 'session_init' &&
      !stateRef.current.challengeVisible &&
      isCustomLoginAttemptCurrent(stateRef.current, sessionId, attemptId);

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
  }, [dispatch, sessionInitKey]);

  // Authoritative verification phase: handoff cookies -> read-only reconcileAccountStatus -> evaluateLoginOutcome.
  const verifyingKey = state?.phase === 'verifying' ? `${state.sessionId}:${state.attemptId}` : null;
  useEffect(() => {
    const current = stateRef.current;
    if (!verifyingKey || !current || current.phase !== 'verifying') return;
    const { sessionId, attemptId, site } = current;
    let cancelled = false;

    const isStillCurrent = () =>
      !cancelled &&
      !lifetimeRef.current.signal.aborted &&
      stateRef.current !== null &&
      stateRef.current.phase === 'verifying' &&
      isCustomLoginAttemptCurrent(stateRef.current, sessionId, attemptId);

    const verificationEvent = (reconciled: AccountReconcileResult) =>
      ({ type: 'verify-resolved', sessionId, attemptId, reconciled }) as const;

    void (async () => {
      let reconciled: AccountReconcileResult;
      try {
        if (site === 'linuxdo') {
          await handoffLinuxDoCookiesRef.current();
          if (!isStillCurrent()) return;
        }
        reconciled = await reconcileAccountStatusRef.current(
          site,
          (result) =>
            isStillCurrent() && reduceCustomLoginState(current, verificationEvent(result)).phase === 'confirmed'
        );
      } catch (error) {
        reconciled = { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(site, error) };
      }
      const latest = stateRef.current;
      if (!latest || !isStillCurrent()) return;
      const event = verificationEvent(reconciled);
      const nextPhase = reduceCustomLoginState(latest, event).phase;
      if (site === 'linuxdo' && nextPhase !== 'confirmed' && nextPhase !== 'confirmation_pending') {
        try {
          await prepareLinuxDoCookieResponseBarrierRef.current();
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
    handoffLinuxDoCookiesRef,
    prepareLinuxDoCookieResponseBarrierRef,
    reconcileAccountStatusRef,
    triggerBestEffortRevokeIfPresent,
    verifyingKey
  ]);

  // Actions
  const onSelectYaohuoEngine = useCallback(
    (engine: YaohuoCaptchaEngine) => {
      const current = stateRef.current;
      if (!current) return;
      dispatch({ type: 'select-yaohuo-engine', sessionId: current.sessionId, engine });
    },
    [dispatch]
  );

  const onFillSavedCredential = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form') return;
    const { sessionId, site } = current;
    void fillNativeFormRef.current(
      site,
      handleNativeCredentialFill,
      () => !lifetimeRef.current.signal.aborted && isActiveCustomLoginSession(stateRef.current, sessionId)
    );
  }, [fillNativeFormRef, handleNativeCredentialFill]);

  const onSubmitForm = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form') return;
    const trimmedAccount = accountValue.trim();
    if (!trimmedAccount || !secretValue) {
      notifyRef.current('请输入账号和密码。');
      return;
    }
    const inlineProvider = getCustomLoginInlineProvider(current.site, current.yaohuoEngine);
    if (inlineProvider && current.inlineCaptcha && isStage1CaptchaPayloadExpired(current.inlineCaptcha)) {
      dispatch({
        type: 'inline-captcha-invalidated',
        sessionId: current.sessionId,
        inlineGeneration: current.inlineCaptchaGeneration,
        remount: true,
        notice: { tone: 'warning', message: '人机验证已过期，请重新完成验证后再点击登录。' }
      });
      return;
    }
    if (getCustomLoginPopupProvider(current.site, current.yaohuoEngine)) {
      Keyboard.dismiss();
    }
    dispatch({
      type: 'submit-form',
      sessionId: current.sessionId,
      attemptId: nextAttemptId(),
      enteredAccount: trimmedAccount
    });
  }, [accountValue, dispatch, nextAttemptId, notifyRef, secretValue]);

  const onSelectTwoFactorMethod = useCallback(
    (method: DiscourseSecondFactorMethod) => {
      const current = stateRef.current;
      if (!current || current.phase !== 'two_factor') return;
      dispatch({ type: 'select-two-factor-method', sessionId: current.sessionId, method });
    },
    [dispatch]
  );

  const onSubmitTwoFactor = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'two_factor') return;
    if (!twoFactorCode.trim()) {
      notifyRef.current('请输入验证码。');
      return;
    }
    Keyboard.dismiss();
    dispatch({
      type: 'submit-two-factor',
      sessionId: current.sessionId,
      attemptId: nextAttemptId()
    });
  }, [dispatch, nextAttemptId, notifyRef, twoFactorCode]);

  const launchBrowserOtpAttempt = useCallback(
    async (current: Extract<CustomLoginState, { phase: 'custom_form' | 'browser_otp_wait' }>) => {
      if (browserOtpLaunchRef.current) return;
      const issue = browserOtpNetworkIssue(readCurrentNetworkProxyStatusRef.current());
      if (issue) {
        notifyRef.current(issue);
        return;
      }
      browserOtpLaunchRef.current = current;
      const lifetime = lifetimeRef.current.signal;
      const { sessionId, baseline } = current;
      const isCurrent = () => {
        const latest = stateRef.current;
        if (lifetime.aborted) return false;
        return current.phase === 'browser_otp_wait'
          ? latest?.phase === 'browser_otp_wait' && isCustomLoginAttemptCurrent(latest, sessionId, current.attemptId)
          : latest === current;
      };
      let started;
      try {
        if (current.phase === 'browser_otp_wait') await cancelLinuxDoBrowserOtpAuth(current.attemptId);
        if (!isCurrent()) return;
        started = await startLinuxDoBrowserOtpAuth({ initialBaseline: baseline, isCurrent });
      } catch (error) {
        if (isCurrent()) {
          if (current.phase === 'browser_otp_wait') dispatch({ type: 'browser-otp-cancel-wait', sessionId });
          notifyRef.current('无法发起浏览器授权登录：' + errorMessage(error));
        }
        return;
      } finally {
        browserOtpLaunchRef.current = null;
      }

      const cancelStarted = () => cancelLinuxDoBrowserOtpAuth(started.attemptId, { keyAlias: started.keyAlias });
      const launchIssue = browserOtpNetworkIssue(readCurrentNetworkProxyStatusRef.current());
      if (!isCurrent() || launchIssue) {
        await cancelStarted();
        if (launchIssue && isCurrent()) {
          if (current.phase === 'browser_otp_wait') dispatch({ type: 'browser-otp-cancel-wait', sessionId });
          notifyRef.current(launchIssue);
        }
        return;
      }
      const next = dispatch(
        current.phase === 'browser_otp_wait'
          ? { type: 'browser-otp-reopen', sessionId, attemptId: started.attemptId }
          : { type: 'start-browser-otp', sessionId, attemptId: started.attemptId, proxyEnabled: false }
      );
      if (next?.phase !== 'browser_otp_wait' || next.attemptId !== started.attemptId) {
        await cancelStarted();
        return;
      }
      setBrowserReturnedFromExternal(false);

      const isWaiting = () =>
        !lifetime.aborted &&
        stateRef.current?.sessionId === sessionId &&
        stateRef.current.phase === 'browser_otp_wait' &&
        stateRef.current.attemptId === started.attemptId;
      const openFn = openBrowserUrlRef.current ?? ((url: string) => WebBrowser.openBrowserAsync(url));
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
    [dispatch, notifyRef, openBrowserUrlRef, readCurrentNetworkProxyStatusRef]
  );

  const onStartBrowserOtp = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form' || current.site !== 'linuxdo') return;
    const liveProxy = readCurrentNetworkProxyStatusRef.current();
    if (proxyEnabled || liveProxy.mode !== 'system') {
      dispatch({
        type: 'start-browser-otp',
        sessionId: current.sessionId,
        attemptId: nextAttemptId(),
        proxyEnabled: true
      });
      return;
    }
    Keyboard.dismiss();
    void launchBrowserOtpAttempt(current).catch(() => notifyRef.current('无法清理浏览器授权，请重新打开登录页。'));
  }, [dispatch, launchBrowserOtpAttempt, nextAttemptId, notifyRef, proxyEnabled, readCurrentNetworkProxyStatusRef]);

  const onReopenBrowserOtp = useCallback(() => {
    const current = stateRef.current;
    if (current?.phase === 'browser_otp_wait' && current.site === 'linuxdo')
      void launchBrowserOtpAttempt(current).catch(() => notifyRef.current('无法清理浏览器授权，请重新打开登录页。'));
  }, [launchBrowserOtpAttempt, notifyRef]);

  const onCancelBrowserOtpWait = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'browser_otp_wait') return;
    void cancelLinuxDoBrowserOtpAuth(current.attemptId);
    setBrowserReturnedFromExternal(false);
    dispatch({
      type: 'browser-otp-cancel-wait',
      sessionId: current.sessionId,
      notice: null
    });
  }, [dispatch]);

  const onSwitchBrowserOtpToGitHub = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'browser_otp_wait') return;
    void cancelLinuxDoBrowserOtpAuth(current.attemptId);
    setBrowserReturnedFromExternal(false);
    Keyboard.dismiss();
    setLegacyWebViewOverride(null);
    setLegacyWebViewKey((value) => value + 1);
    dispatch({
      type: 'browser-otp-switch-github',
      sessionId: current.sessionId,
      attemptId: nextAttemptId()
    });
  }, [dispatch, nextAttemptId]);

  const onOpenGitHubPathA = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.site !== 'linuxdo') return;
    if (current.phase === 'browser_otp_wait') {
      onSwitchBrowserOtpToGitHub();
      return;
    }
    if (current.phase !== 'custom_form') return;
    Keyboard.dismiss();
    setLegacyWebViewOverride(null);
    setLegacyWebViewKey((value) => value + 1);
    dispatch({
      type: 'start-github-oauth',
      sessionId: current.sessionId,
      attemptId: nextAttemptId()
    });
  }, [dispatch, nextAttemptId, onSwitchBrowserOtpToGitHub]);

  const onOpenLegacyWebView = useCallback(() => {
    const current = stateRef.current;
    if (!current || (current.phase !== 'custom_form' && current.phase !== 'two_factor')) return;
    Keyboard.dismiss();
    setLegacyWebViewOverride(null);
    setLegacyWebViewKey((value) => value + 1);
    dispatch({
      type: 'open-legacy-webview',
      sessionId: current.sessionId,
      attemptId: nextAttemptId(),
      reason: current.phase === 'two_factor' ? 'two-factor-fallback' : 'user-fallback'
    });
  }, [dispatch, nextAttemptId]);

  const goBack = useCallback(() => {
    const current = stateRef.current;
    if (!current) return;
    if (current.phase === 'captcha_popup_stage1') {
      dispatch({ type: 'captcha-popup-dismissed', sessionId: current.sessionId, attemptId: current.attemptId });
      return;
    }
    if (current.phase === 'two_factor') {
      setTwoFactorCode('');
      dispatch({ type: 'two-factor-back-to-form', sessionId: current.sessionId, notice: null });
      return;
    }
    if (current.phase === 'github_oauth') {
      setLegacyWebViewOverride(null);
      dispatch({ type: 'github-oauth-back-to-form', sessionId: current.sessionId, notice: null });
      return;
    }
    if (current.phase === 'browser_otp_wait') {
      onCancelBrowserOtpWait();
      return;
    }
    if (current.phase === 'legacy_webview' && current.entryMode !== 'cf-recovery') {
      setLegacyWebViewOverride(null);
      dispatch({ type: 'legacy-webview-back-to-form', sessionId: current.sessionId, notice: null });
    }
  }, [dispatch, onCancelBrowserOtpWait]);

  const onConfirmAmbiguousAccount = useCallback(async () => {
    const current = stateRef.current;
    if (
      !current ||
      (current.phase !== 'custom_form' && current.phase !== 'legacy_webview') ||
      current.lastOutcome?.kind !== 'ambiguous-baseline-account'
    )
      return;
    const needsSessionInit =
      current.site === 'linuxdo' &&
      (isSessionInitializationPending(current) || !(await hasLinuxDoInitializationCookies()));
    if (stateRef.current !== current || lifetimeRef.current.signal.aborted) return;
    dispatch({
      type: 'confirm-ambiguous-account',
      sessionId: current.sessionId,
      attemptId: nextAttemptId(),
      needsSessionInit
    });
  }, [dispatch, nextAttemptId]);

  const onRetryAmbiguousAccount = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form') return;
    clearInMemoryOtp();
    triggerBestEffortRevokeIfPresent(current.sessionId);
    dispatch({ type: 'retry-ambiguous-account', sessionId: current.sessionId });
  }, [clearInMemoryOtp, dispatch, triggerBestEffortRevokeIfPresent]);

  // Stage 1 callbacks
  const onStage1Token = useCallback(
    (payload: Stage1CaptchaPayload) => {
      const current = stateRef.current;
      if (!current) return;
      if (current.phase === 'custom_form') {
        if (payload.provider !== 'turnstile') return;
        // LIVE-ACCOUNT-02: inline Turnstile completion NEVER auto-submits!
        dispatch({
          type: 'inline-captcha-ready',
          sessionId: current.sessionId,
          inlineGeneration: current.inlineCaptchaGeneration,
          captcha: payload
        });
        return;
      }
      if (current.phase === 'captcha_popup_stage1' && payload.provider !== 'turnstile') {
        dispatch({
          type: 'captcha-popup-succeeded',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          captchaPayload: payload
        });
      }
    },
    [dispatch]
  );

  const onInlineCaptchaReset = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form') return;
    dispatch({
      type: 'inline-captcha-invalidated',
      sessionId: current.sessionId,
      inlineGeneration: current.inlineCaptchaGeneration,
      remount: true,
      notice: null
    });
  }, [dispatch]);

  const onStage1Expired = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'custom_form') return;
    dispatch({
      type: 'inline-captcha-invalidated',
      sessionId: current.sessionId,
      inlineGeneration: current.inlineCaptchaGeneration,
      notice: { tone: 'warning', message: '人机验证已过期，请重新完成验证。' }
    });
  }, [dispatch]);

  const onStage1Close = useCallback(
    (_reason: 'userDismiss' = 'userDismiss') => {
      const current = stateRef.current;
      if (!current || current.phase !== 'captcha_popup_stage1') return;
      dispatch({
        type: 'captcha-popup-dismissed',
        sessionId: current.sessionId,
        attemptId: current.attemptId
      });
    },
    [dispatch]
  );

  const onStage1Error = useCallback(
    (message: string) => {
      const current = stateRef.current;
      if (!current) return;
      if (current.phase === 'custom_form') {
        dispatch({
          type: 'inline-captcha-invalidated',
          sessionId: current.sessionId,
          inlineGeneration: current.inlineCaptchaGeneration,
          notice: { tone: 'warning', message: message || '人机验证加载异常，请重试或切换其他方式。' }
        });
        return;
      }
      if (current.phase === 'captcha_popup_stage1') {
        dispatch({
          type: 'captcha-popup-failed',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          message: message || '人机验证未能完成，请重试或切换其他方式。'
        });
      }
    },
    [dispatch]
  );

  const onStage1Message = useCallback(
    (event: WebViewMessageEvent) => {
      const current = stateRef.current;
      if (!current) return;
      if (!isTrustedCustomLoginMessageOrigin(current.site, String(event.nativeEvent.url || ''))) return;
      const expectedNonce =
        current.phase === 'custom_form'
          ? `${current.sessionId}_inline_${current.inlineCaptchaGeneration}`
          : current.phase === 'captcha_popup_stage1'
            ? `${current.sessionId}_popup_${current.attemptId}`
            : undefined;
      if (!expectedNonce) return;
      const parsed = parseStage1BridgeMessage(event.nativeEvent.data, current.site, expectedNonce);
      if (!parsed) return;
      if (parsed.type === 'stage1-token') {
        onStage1Token(parsed.payload);
      } else if (parsed.type === 'stage1-expired') {
        onStage1Expired();
      } else if (parsed.type === 'stage1-close') {
        onStage1Close(parsed.reason);
      } else if (parsed.type === 'stage1-error') {
        onStage1Error(parsed.message);
      }
    },
    [onStage1Close, onStage1Error, onStage1Expired, onStage1Token]
  );

  // Stage 2 callbacks (ZERO auto-replay of any write!)
  const onStage2Result = useCallback(
    (result: Stage2ResultMessage) => {
      if (result.outcome === 'logout-submit') return;
      const current = stateRef.current;
      if (!current) return;
      if (current.site !== result.site || !isCustomLoginAttemptCurrent(current, current.sessionId, result.attemptId)) {
        return;
      }

      if (current.phase === 'browser_otp_redeem') {
        if (result.outcome === 'otp-redirected') {
          clearInMemoryOtp();
          dispatch({
            type: 'browser-otp-redirected',
            sessionId: current.sessionId,
            attemptId: current.attemptId
          });
          return;
        }
        if (result.outcome === 'redirect-legacy' && result.reason === 'cf-challenge') {
          if (!result.writeSent) {
            dispatch({
              type: 'browser-otp-preflight-challenge',
              sessionId: current.sessionId,
              attemptId: current.attemptId
            });
            return;
          }
          clearInMemoryOtp();
          dispatch({
            type: 'browser-otp-uncertain',
            sessionId: current.sessionId,
            attemptId: current.attemptId,
            reason: 'cf-challenge'
          });
          return;
        }
        if (result.outcome === 'rejected' || !result.writeSent) {
          clearInMemoryOtp();
          triggerBestEffortRevokeIfPresent(current.sessionId);
          dispatch({
            type: 'browser-otp-rejected',
            sessionId: current.sessionId,
            attemptId: current.attemptId,
            message: ('message' in result && result.message) || '浏览器授权未完成，请重新发起登录。'
          });
          return;
        }
        clearInMemoryOtp();
        dispatch({
          type: 'browser-otp-uncertain',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          reason: result.outcome === 'uncertain' ? result.reason : result.outcome,
          message: 'message' in result ? result.message : undefined
        });
        return;
      }

      if (current.phase !== 'clean_submit_stage2') return;
      const verifyYaohuoBeforeFallback =
        current.site === 'yaohuo' &&
        result.outcome === 'redirect-legacy' &&
        result.reason === 'yaohuo-risk' &&
        result.writeSent;
      if (current.site === 'yaohuo') {
        const status = 'status' in result ? result.status : undefined;
        const outcome =
          result.outcome === 'credential-submit'
            ? 'success'
            : verifyYaohuoBeforeFallback
              ? 'partial'
              : result.outcome === 'redirect-legacy'
                ? 'blocked'
                : 'failure';
        const reason =
          result.outcome === 'redirect-legacy'
            ? 'verification_required'
            : status !== undefined && status >= 400
              ? 'http_error'
              : result.outcome === 'rejected'
                ? result.writeSent
                  ? 'site_notice'
                  : 'invalid_response'
                : result.outcome === 'uncertain'
                  ? 'unconfirmed'
                  : undefined;
        finishDiagnosticTrace(createTrace('credential', 'submit'), outcome, {
          source: current.site,
          channel: 'webview',
          status,
          didAttemptWrite: result.writeSent,
          reason
        });
      }

      if (result.outcome === 'discourse-session' && current.site === 'linuxdo') {
        dispatch({
          type: 'stage2-discourse-session-ok',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          receipt: {
            kind: 'discourse-session',
            site: 'linuxdo',
            userId: result.userId,
            username: result.username
          }
        });
        return;
      }

      if (result.outcome === 'credential-submit') {
        dispatch({
          type: 'stage2-submit-completed',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          receipt: {
            kind: 'credential-submit',
            site: current.site,
            enteredAccount: current.enteredAccount,
            ...(result.userId ? { userId: result.userId } : {}),
            ...(result.username ? { username: result.username } : {})
          }
        });
        return;
      }

      if (result.outcome === 'require-2fa') {
        setTwoFactorCode('');
        if (result.site === 'nodeseek') {
          const challenge: NodeSeekSecondFactorChallenge = {
            site: 'nodeseek',
            otpSession: result.otpSession,
            enteredAccount: current.enteredAccount
          };
          dispatch({
            type: 'stage2-require-2fa',
            sessionId: current.sessionId,
            attemptId: current.attemptId,
            challenge
          });
          return;
        }
        const availableMethods: DiscourseSecondFactorMethod[] = [];
        const methodsDeclared = result.totpEnabled !== undefined || result.backupEnabled !== undefined;
        if (result.totpEnabled !== false) availableMethods.push(1);
        if (result.backupEnabled) availableMethods.push(2);
        const challenge: LinuxDoSecondFactorChallenge = {
          site: 'linuxdo',
          enteredAccount: current.enteredAccount,
          ...(result.hCaptchaTempExpiresAt ? { hCaptchaTempExpiresAt: result.hCaptchaTempExpiresAt } : {}),
          ...(methodsDeclared ? { availableMethods } : {}),
          defaultMethod: availableMethods[0] ?? 1,
          reason: result.reason
        };
        dispatch({
          type: 'stage2-require-2fa',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          challenge,
          ...(result.error ? { notice: { tone: 'warning', message: result.error } } : {})
        });
        return;
      }

      if (result.outcome === 'redirect-legacy' && !verifyYaohuoBeforeFallback) {
        let safeTargetUrl: string | undefined;
        if (result.reason === 'nodeseek-email-signin' && result.targetUrl && current.site === 'nodeseek') {
          safeTargetUrl = validateSameOriginRedirectUrl('nodeseek', result.targetUrl, '/emailSignIn.html') ?? undefined;
        } else if (result.targetUrl) {
          safeTargetUrl = validateSameOriginRedirectUrl(current.site, result.targetUrl) ?? undefined;
        }
        Keyboard.dismiss();
        setLegacyWebViewOverride(null);
        setLegacyWebViewKey((value) => value + 1);
        dispatch({
          type: 'stage2-redirect-legacy',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          reason: result.reason,
          ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
          ...(result.message ? { message: result.message } : {})
        });
        return;
      }

      if (result.outcome === 'uncertain' && !result.writeSent) {
        dispatch({
          type: 'stage2-rejected',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          receipt: { kind: 'rejected', site: current.site, message: result.message || '登录请求尚未发送，请重试。' }
        });
        return;
      }
      if (result.outcome === 'rejected') {
        const challenge = current.twoFactorChallenge;
        const wrongCode =
          /^(?:invalid[_ -](?:totp|otp|2fa)(?:[_ -]code)?|(?:invalid|incorrect) (?:verification|authenticator) code|(?:两步|双重|动态|二步)?验证码(?:不正确|错误))[.!。！]?$/i;
        if (
          current.submitKind === 'two-factor' &&
          challenge?.site === 'nodeseek' &&
          result.writeSent &&
          (wrongCode.test(result.message) || wrongCode.test(result.code || '')) &&
          !/过期|失效|锁定|限制|expired|locked|too[_ -]many/i.test((result.code || '') + ' ' + result.message)
        ) {
          setTwoFactorCode('');
          dispatch({
            type: 'stage2-require-2fa',
            sessionId: current.sessionId,
            attemptId: current.attemptId,
            challenge,
            notice: { tone: 'error', message: result.message }
          });
          return;
        }
        dispatch({
          type: 'stage2-rejected',
          sessionId: current.sessionId,
          attemptId: current.attemptId,
          receipt: {
            kind: 'rejected',
            site: current.site,
            message: result.message || '登录未通过，请检查账号和密码。',
            ...(result.code ? { code: result.code } : {})
          }
        });
        return;
      }

      // An uncertain write is never replayed automatically.
      dispatch({
        type: 'stage2-submit-completed',
        sessionId: current.sessionId,
        attemptId: current.attemptId,
        receipt: {
          kind: 'uncertain',
          site: current.site,
          reason:
            result.outcome === 'uncertain' || result.outcome === 'redirect-legacy' ? result.reason : result.outcome,
          ...('message' in result && result.message ? { message: result.message } : {}),
          enteredAccount: current.enteredAccount
        }
      });
    },
    [clearInMemoryOtp, dispatch, triggerBestEffortRevokeIfPresent]
  );

  const onStage2Message = useCallback(
    (event: WebViewMessageEvent) => {
      const current = stateRef.current;
      if (!current || (current.phase !== 'clean_submit_stage2' && current.phase !== 'browser_otp_redeem')) return;
      if (!isTrustedCustomLoginMessageOrigin(current.site, String(event.nativeEvent.url || ''))) return;
      const parsed = parseStage2BridgeMessage(event.nativeEvent.data, current.site, current.attemptId);
      if (!parsed || parsed.type !== 'stage2-result') return;
      onStage2Result(parsed);
    },
    [onStage2Result]
  );

  // Mount lifecycle tracking (enforces Stage 1 unmount -> Stage 2 mount AND linuxDoCookies.observeMount)
  const onStage1MountChange = useCallback(
    (mounted: boolean) => {
      setStage1Mounted(mounted);
      reportLinuxDoWebViewMount('stage1', mounted);
    },
    [reportLinuxDoWebViewMount]
  );

  const onStage2MountChange = useCallback(
    (mounted: boolean) => reportLinuxDoWebViewMount('stage2', mounted),
    [reportLinuxDoWebViewMount]
  );

  const onSessionInitMountChange = useCallback(
    (mounted: boolean) => reportLinuxDoWebViewMount('sessionInit', mounted),
    [reportLinuxDoWebViewMount]
  );

  const onLegacyWebViewMountChange = useCallback(
    (mounted: boolean) => reportLinuxDoWebViewMount('legacy', mounted),
    [reportLinuxDoWebViewMount]
  );

  // Session init WebView callbacks (linux.do _rt)
  const onSessionInitMessage = useCallback(
    (event: WebViewMessageEvent, attemptId: string, probeId: number) => {
      const current = stateRef.current;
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
    [commitLinuxDoWebViewUserAgent, dispatch]
  );

  const onSessionInitError = useCallback(
    (message: string, attemptId: string) => {
      const current = stateRef.current;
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
    [clearInMemoryOtp, dispatch, triggerBestEffortRevokeIfPresent]
  );

  const onContinueBrowserOtp = useCallback(() => {
    const current = stateRef.current;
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
  }, [dispatch, onSessionInitError]);

  // Legacy & GitHub Path A WebView callbacks
  const onLegacyWebViewCheckLogin = useCallback(async () => {
    const current = stateRef.current;
    if (!current || (current.phase !== 'legacy_webview' && current.phase !== 'github_oauth')) return;
    if (getLegacyWebViewClear(current, legacyWebViewClearRef.current)?.phase === 'clearing') return;
    const page = sessionInitPageRef.current;
    let initialized = false;
    if (
      current.site === 'linuxdo' &&
      page?.pageStatus === 'logged-in' &&
      page.hasSessionInitialization &&
      page.hasChallengeMarker === false
    ) {
      initialized = await hasLinuxDoInitializationCookies();
      if (stateRef.current !== current || sessionInitPageRef.current !== page || lifetimeRef.current.signal.aborted)
        return;
    }
    const { sessionId, attemptId } = current;
    if (current.phase === 'github_oauth') dispatch({ type: 'github-oauth-landed', sessionId, attemptId, initialized });
    else
      dispatch({
        type: 'legacy-webview-login-detected',
        sessionId,
        attemptId,
        needsSessionInit: current.site === 'linuxdo' && !initialized
      });
  }, [dispatch]);

  const onLegacyWebViewMessage = useCallback(
    (event: WebViewMessageEvent, attemptId: string, probeId: number) => {
      const current = stateRef.current;
      if (
        !current ||
        current.attemptId !== attemptId ||
        (current.phase !== 'legacy_webview' && current.phase !== 'github_oauth')
      )
        return;
      if (current.site === 'linuxdo') {
        const parsed = parseSessionInitProbeMessage(event, probeId);
        if (!parsed) return;
        if (parsed.userAgent) commitLinuxDoWebViewUserAgent(parsed.userAgent);
        sessionInitPageRef.current = parsed.page;
        if (parsed.page.hasChallengeMarker !== false) return;
        const evidence = { type: 'login-webview-session', sessionId: current.sessionId, attemptId } as const;
        if (parsed.page.pageStatus === 'logged-out') {
          dispatch({ ...evidence, status: 'logged-out' });
          return;
        }
        if (parsed.page.pageStatus !== 'logged-in') return;

        const githubLanded = current.phase === 'github_oauth' && isGitHubOAuthLandedUrl(parsed.documentUrl);
        const legacyNeedsCheck =
          current.phase === 'legacy_webview' &&
          (current.baseline.status !== 'logged-in' ||
            current.baseline.identityTrust !== 'confirmed' ||
            Boolean(current.linuxDoInitialization));
        if (!githubLanded && !legacyNeedsCheck) return;
        dispatch({ ...evidence, status: 'initialization-pending' });
        if (githubLanded) {
          void onLegacyWebViewCheckLogin();
        } else if (parsed.page.hasSessionInitialization) {
          void hasLinuxDoInitializationCookies().then((initialized) => {
            if (initialized && sessionInitPageRef.current === parsed.page && !lifetimeRef.current.signal.aborted) {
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
    [commitLinuxDoWebViewUserAgent, commitNodeSeekWebViewUserAgent, dispatch, onLegacyWebViewCheckLogin]
  );

  const onLegacyWebViewClearLogin = useCallback(() => {
    const current = stateRef.current;
    const owner = lifetimeRef.current.signal;
    if (
      owner.aborted ||
      current?.phase !== 'legacy_webview' ||
      getLegacyWebViewClear(current, legacyWebViewClearRef.current)?.phase === 'clearing'
    )
      return;
    const clear: LegacyWebViewClear = { phase: 'clearing', sessionId: current.sessionId, attemptId: current.attemptId };
    const isCurrent = () =>
      !owner.aborted && getLegacyWebViewClear(stateRef.current, legacyWebViewClearRef.current) === clear;
    sessionInitPageRef.current = null;
    // Unmount legacy WebView first so linuxDoCookies.awaitUnmount() resolves before native cookie clear.
    commitLegacyWebViewClear(clear);
    void clearLoginState(current.site, isCurrent)
      .then((cleared) => {
        if (!isCurrent()) return;
        if (cleared) {
          dispatch({
            type: 'legacy-webview-login-cleared',
            sessionId: current.sessionId,
            attemptId: current.attemptId
          });
          setLegacyWebViewOverride(null);
          setLegacyWebViewKey((value) => value + 1);
          notifyRef.current('已清除登录状态。');
        }
        commitLegacyWebViewClear(null);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        commitLegacyWebViewClear(current.site === 'linuxdo' ? { ...clear, phase: 'failed' } : null);
        notifyRef.current(`清除登录失败：${errorMessage(error)}`);
      });
  }, [clearLoginState, commitLegacyWebViewClear, dispatch, notifyRef]);

  const onLegacyNavigation = useCallback(
    (attemptId: string, kind: 'initial-load' | 'navigation') => {
      const current = stateRef.current;
      if (
        !current ||
        current.attemptId !== attemptId ||
        (current.phase !== 'legacy_webview' && current.phase !== 'github_oauth')
      )
        return;
      sessionInitPageRef.current = null;
      if (kind === 'navigation') {
        dispatch({ type: 'login-webview-session', sessionId: current.sessionId, attemptId, status: 'navigated' });
      }
    },
    [dispatch]
  );

  const onLegacyWebViewRefresh = useCallback(() => {
    const current = stateRef.current;
    if (current?.attemptId) onLegacyNavigation(current.attemptId, 'navigation');
    if (getLegacyWebViewClear(current, legacyWebViewClearRef.current)?.phase === 'failed') {
      commitLegacyWebViewClear(null);
    }
    setLegacyWebViewKey((value) => value + 1);
  }, [commitLegacyWebViewClear, onLegacyNavigation]);

  const onLegacyWebViewOpenSitePage = useCallback(() => {
    const current = stateRef.current;
    if (!current || current.phase !== 'legacy_webview' || current.site === 'nodeseek') return;
    setLegacyWebViewOverride({
      sessionId: current.sessionId,
      attemptId: current.attemptId,
      url: current.site === 'linuxdo' ? LINUXDO_CHALLENGE_LOGIN_URL : `${YAOHUO_URL}/`
    });
    onLegacyWebViewRefresh();
  }, [onLegacyWebViewRefresh]);

  // Derived view values
  const visible = state !== null && state.phase !== 'confirmed' && state.phase !== 'cancelled';
  const site = state?.site ?? null;
  // Use live proxy status so slow-start OTP redemption never gets stuck on a stale render-closure blockMessage.
  const liveProxyStatus = readCurrentNetworkProxyStatus();
  const otpNetworkIssue = browserOtpNetworkIssue(liveProxyStatus);
  useEffect(() => {
    if (!otpNetworkIssue) flushDeferredRevokes();
  }, [flushDeferredRevokes, otpNetworkIssue]);
  const effectiveProxyEnabled = liveProxyStatus.mode !== 'system' || proxyEnabled;
  const liveProxyBlockMessage = liveProxyStatus.blockMessage;
  const activeLegacyWebViewClear = getLegacyWebViewClear(state, legacyWebViewClear);
  const legacyWebViewClearing = activeLegacyWebViewClear?.phase === 'clearing';
  const effectiveWebViewBlockMessage = legacyWebViewClearing
    ? '正在清除登录状态…'
    : activeLegacyWebViewClear?.phase === 'failed'
      ? '登录清理未完成，请点击刷新重试或重新打开登录页。'
      : site
        ? (state?.phase === 'preparing' ? state.preparationError : '') ||
          liveProxyBlockMessage ||
          authSurfaceBlockMessage(site)
        : liveProxyBlockMessage || webViewBlockMessage;
  const inlineCaptchaProvider =
    state && state.phase === 'custom_form' ? getCustomLoginInlineProvider(state.site, state.yaohuoEngine) : null;
  const inlineCaptchaNonce = state ? `${state.sessionId}_inline_${state.inlineCaptchaGeneration}` : '';
  const popupCaptchaNonce =
    state && state.phase === 'captcha_popup_stage1' ? `${state.sessionId}_popup_${state.attemptId}` : '';

  const shouldMountInlineStage1 = Boolean(
    visible && state?.phase === 'custom_form' && inlineCaptchaProvider !== null && !effectiveWebViewBlockMessage
  );
  const shouldMountPopupStage1 = Boolean(
    visible && state?.phase === 'captcha_popup_stage1' && !effectiveWebViewBlockMessage
  );

  const claimStage2Submission = useCallback(
    (request: Pick<CustomLoginStage2Request, 'site' | 'attemptId'>) => {
      const current = stateRef.current;
      if (
        !current ||
        (current.phase !== 'clean_submit_stage2' && current.phase !== 'browser_otp_redeem') ||
        current.attemptId !== request.attemptId ||
        current.site !== request.site
      )
        return false;
      if (current.submissionDispatched) return 'already-sent' as const;
      const network = readCurrentNetworkProxyStatusRef.current();
      if (network.blockMessage || (current.phase === 'browser_otp_redeem' && browserOtpNetworkIssue(network)))
        return false;
      dispatch({ type: 'stage2-dispatched', sessionId: current.sessionId, attemptId: current.attemptId });
      return true;
    },
    [dispatch, readCurrentNetworkProxyStatusRef]
  );

  const stage2Interrupted = Boolean(
    effectiveWebViewBlockMessage || (state?.phase === 'browser_otp_redeem' && otpNetworkIssue)
  );
  useEffect(() => {
    const current = stateRef.current;
    if (
      !stage2Interrupted ||
      !current ||
      (current.phase !== 'clean_submit_stage2' && current.phase !== 'browser_otp_redeem') ||
      !current.submissionDispatched
    )
      return;
    onStage2Result({
      type: 'stage2-result',
      site: current.site,
      attemptId: current.attemptId,
      outcome: 'uncertain',
      writeSent: true,
      reason: 'network-error',
      message: '登录提交已中断，正在核对账号状态。'
    });
  }, [stage2Interrupted, onStage2Result]);

  // Strict Stage 1 unmount -> Stage 2 mount guarantee:
  // stage2Request is null while stage1Mounted === true or while WebView is blocked.
  const stage2Request = useMemo<CustomLoginStage2Request | null>(() => {
    if (!visible || !state || stage1Mounted || effectiveWebViewBlockMessage) return null;
    if (state.phase === 'browser_otp_redeem') {
      const liveProxy = readCurrentNetworkProxyStatusRef.current();
      const preparation = getWebViewPreparationRef.current('linuxdo');
      if (liveProxy.blockMessage !== '' || liveProxy.mode !== 'system' || preparation?.ready !== true) {
        return null;
      }
      const otpSecrets = inMemoryOtpRef.current;
      if (!otpSecrets || otpSecrets.sessionId !== state.sessionId || otpSecrets.attemptId !== state.attemptId) {
        return null;
      }
      return {
        kind: 'otp',
        site: 'linuxdo',
        attemptId: state.attemptId,
        otp: otpSecrets.otp,
        submitScript: buildLinuxDoOtpRedeemScript(state.attemptId, otpSecrets.otp)
      };
    }
    if (state.phase !== 'clean_submit_stage2') return null;

    if (state.submitKind === 'two-factor' && state.twoFactorChallenge) {
      if (state.twoFactorChallenge.site === 'linuxdo' && state.site === 'linuxdo') {
        const method = state.selectedSecondFactorMethod ?? 1;
        return {
          kind: 'two-factor',
          site: 'linuxdo',
          attemptId: state.attemptId,
          account: state.enteredAccount,
          secret: secretValue,
          secondFactorCode: twoFactorCode.trim(),
          secondFactorMethod: method,
          submitScript: buildLinuxDoTwoFactorSubmitScript(
            state.attemptId,
            state.enteredAccount,
            secretValue,
            twoFactorCode.trim(),
            method
          )
        };
      }
      if (state.twoFactorChallenge.site === 'nodeseek' && state.site === 'nodeseek') {
        return {
          kind: 'two-factor',
          site: 'nodeseek',
          attemptId: state.attemptId,
          otpSession: state.twoFactorChallenge.otpSession,
          secondFactorCode: twoFactorCode.trim(),
          submitScript: buildNodeSeekTwoFactorSubmitScript(
            state.attemptId,
            state.twoFactorChallenge.otpSession,
            twoFactorCode.trim()
          )
        };
      }
      return null;
    }

    if (!state.captchaPayload) return null;
    if (state.site === 'linuxdo' && state.captchaPayload.provider === 'hcaptcha') {
      return {
        kind: 'credentials',
        site: 'linuxdo',
        attemptId: state.attemptId,
        account: state.enteredAccount,
        secret: secretValue,
        captchaPayload: state.captchaPayload,
        yaohuoEngine: state.yaohuoEngine,
        submitScript: buildLinuxDoCredentialSubmitScript(
          state.attemptId,
          state.enteredAccount,
          secretValue,
          state.captchaPayload.token
        )
      };
    }
    if (state.site === 'nodeseek' && state.captchaPayload.provider === 'turnstile') {
      return {
        kind: 'credentials',
        site: 'nodeseek',
        attemptId: state.attemptId,
        account: state.enteredAccount,
        secret: secretValue,
        captchaPayload: state.captchaPayload,
        yaohuoEngine: state.yaohuoEngine,
        submitScript: buildNodeSeekCredentialSubmitScript(
          state.attemptId,
          state.enteredAccount,
          secretValue,
          state.captchaPayload.token
        )
      };
    }
    if (state.site === 'yaohuo' && state.captchaPayload.provider !== 'hcaptcha') {
      return {
        kind: 'credentials',
        site: 'yaohuo',
        attemptId: state.attemptId,
        account: state.enteredAccount,
        secret: secretValue,
        captchaPayload: state.captchaPayload,
        yaohuoEngine: state.yaohuoEngine,
        submitScript: buildYaohuoCredentialSubmitScript(
          state.attemptId,
          state.enteredAccount,
          secretValue,
          state.yaohuoEngine,
          state.captchaPayload
        )
      };
    }
    return null;
  }, [
    effectiveWebViewBlockMessage,
    getWebViewPreparationRef,
    readCurrentNetworkProxyStatusRef,
    secretValue,
    stage1Mounted,
    state,
    twoFactorCode,
    visible
  ]);

  const sessionInitActive = Boolean(
    visible && state?.phase === 'session_init' && state.site === 'linuxdo' && !effectiveWebViewBlockMessage
  );

  const activeLegacyOverrideUrl =
    state?.phase === 'legacy_webview' &&
    legacyWebViewOverride &&
    legacyWebViewOverride.sessionId === state.sessionId &&
    legacyWebViewOverride.attemptId === state.attemptId
      ? legacyWebViewOverride.url
      : undefined;
  const legacyWebViewUrl = state
    ? defaultLegacyUrlForSite(
        state.site,
        state.phase,
        activeLegacyOverrideUrl ?? (state.phase === 'legacy_webview' ? state.targetUrl : undefined)
      )
    : '';

  const legacyWebViewNavigation = useCallback(
    (request: LoginNavigationRequest) => {
      const current = stateRef.current;
      if (!current) return false;
      if (current.site === 'linuxdo') {
        if (current.phase === 'github_oauth' || current.phase === 'legacy_webview') {
          return loginNavigation.linuxdoOAuth
            ? loginNavigation.linuxdoOAuth(request)
            : shouldOpenLinuxDoLoginWebViewUrl(request.url, 'github-oauth');
        }
        return loginNavigation.linuxdo(request);
      }
      if (current.site === 'nodeseek') return loginNavigation.nodeseek(request);
      return loginNavigation.yaohuo(request);
    },
    [loginNavigation]
  );

  const credentialSaved = site ? credentialSummaries[site].hasCredential : false;
  const credentialFillBusy = Boolean(site && nativeFillPendingSite === site);
  const canSubmitForm = Boolean(
    state &&
    canSubmitCustomLoginForm(state) &&
    accountValue.trim().length > 0 &&
    secretValue.length > 0 &&
    !effectiveWebViewBlockMessage
  );
  const primaryButtonLabel = state ? getCustomLoginPrimaryButtonLabel(state) : '登录';
  const canGoBack = Boolean(
    state &&
    (state.phase === 'captcha_popup_stage1' ||
      state.phase === 'two_factor' ||
      state.phase === 'github_oauth' ||
      state.phase === 'browser_otp_wait' ||
      (state.phase === 'legacy_webview' && state.entryMode !== 'cf-recovery'))
  );
  const ambiguousAccountUser: UserIdentity | null =
    (state?.phase === 'custom_form' || state?.phase === 'legacy_webview') &&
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
    inlineCaptchaProvider,
    inlineCaptchaNonce,
    popupCaptchaNonce,
    shouldMountInlineStage1,
    shouldMountPopupStage1,
    claimStage2Submission,
    stage2Request,
    sessionInitActive,
    legacyWebViewUrl,
    legacyWebViewKey,
    legacyWebViewNavigation,
    legacyWebViewChecking: legacyWebViewClearing,
    primaryButtonLabel,
    canSubmitForm,
    canGoBack,
    ambiguousAccountUser,
    openCustomLogin,
    handleDiscourseAuthRedirect,
    closeCustomLogin,
    goBack,
    onAccountChange: setAccountValue,
    onSecretChange: setSecretValue,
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
    onOpenLegacyWebView,
    onConfirmAmbiguousAccount,
    onRetryAmbiguousAccount,
    onInlineCaptchaReset,
    onStage1Token,
    onStage1Expired,
    onStage1Close,
    onStage1Error,
    onStage1Message,
    onStage1MountChange,
    onStage2Result,
    onStage2Message,
    onStage2MountChange,
    onSessionInitNavigation: () => {
      sessionInitPageRef.current = null;
      const current = stateRef.current;
      if (current?.phase === 'session_init' && current.resumeOtp)
        dispatch({ type: 'session-init-challenge', sessionId: current.sessionId, attemptId: current.attemptId });
    },
    onSessionInitChallenge: (attemptId: string) => {
      const current = stateRef.current;
      if (current?.phase === 'session_init' && current.attemptId === attemptId)
        dispatch({ type: 'session-init-challenge', sessionId: current.sessionId, attemptId });
    },
    onPendingConfirmation: (action: 'retry-confirmation' | 'restart-login') => {
      const current = stateRef.current;
      if (current?.phase === 'confirmation_pending') {
        if (action === 'restart-login') {
          triggerBestEffortRevokeIfPresent(current.sessionId);
          if (current.site === 'linuxdo') {
            openCustomLogin('linuxdo');
            return;
          }
        }
        dispatch({ type: action, sessionId: current.sessionId, attemptId: current.attemptId });
      }
    },
    onSessionInitMessage,
    onContinueBrowserOtp,
    onSessionInitError,
    onSessionInitMountChange,
    onLegacyWebViewMessage,
    onLegacyNavigation,
    onLegacyWebViewCheckLogin,
    onLegacyWebViewClearLogin,
    onLegacyWebViewOpenSitePage,
    onLegacyWebViewRefresh,
    onLegacyWebViewMountChange
  };
}
