import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { DeviceEventEmitter } from 'react-native';
import { CancelledError, isCancelledError } from '@tanstack/react-query';
import type { WebView } from 'react-native-webview';
import { markAccountSessionHandoffPending, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { getDefaultAndroidWebViewUserAgent } from '@/platform/android/androidWebViewUserAgent';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { accountQueryKeys, appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { nodeSeekAttendanceQuery } from '@/sources/accountAttendance';
import { errorMessage } from '@/platform/network/errors';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { buildSiteLogoutScript, type Stage2ResultMessage } from '@/platform/network/customLoginScripts';
import {
  readManagedCookieHeader,
  setLinuxDoCookieResponseBarrier,
  setLinuxDoMediaRecheck
} from '@/platform/network/managedCookies';
import { createReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import {
  accountSessionAccess,
  accountSessionIdentityKey,
  createAccountSessionSnapshot,
  type AccountSessionSnapshot,
  type ScopedSiteSessionEvent,
  type SessionSite
} from '@/domain/session/siteSessionState';
import { sessionSources, sourceCatalog, sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import {
  beginAuthSurface,
  canBeginSiteVerification,
  claimAuthSurfaceReconciliation,
  trackAuthReconciliation,
  closeOtherAuthSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  finishAuthSurface,
  hasAuthSurfaceBarrierForSource,
  hasOpenAuthDocument,
  hasOpenAuthSurfaceTicket,
  isAuthSurfaceVisible,
  needsAccountHandoff,
  pendingAuthHandoff,
  prepareLinuxDoSurfaceOpen,
  promoteUnresolvedReconciliations,
  releaseAuthSurface,
  showAuthSurface,
  takeLinuxDoCompanionHandoffs,
  type AuthSurface,
  type AuthSurfaceCloseReason,
  type AuthSurfaceHandoff,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type {
  AccountReconcileResult,
  CredentialSite,
  LinuxDoPacketAuthorization,
  LinuxDoReadingRecovery,
  NotificationSessionAccess,
  RequestAccountRecheck
} from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest, ReadRecovery } from '@/platform/query/readRecovery';
import { resolveForumReadPlan, type ForumReadSession } from '@/domain/forum/readPlan';
import type { Screen } from '@/ui/navigation/types';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { NodeSeekAccountOverview, NodeSeekAttendanceBoard } from '@/domain/forum/accountData';
import {
  assertWritableSessionReconciled,
  ensureWritableSessionTicket,
  validateWritableSessionTicket,
  type SessionRuntimeSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useAccountStatusController } from './useAccountStatusController';
import { useLocalIdentityRestore } from './useLocalIdentityRestore';
import { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import { createAuthSurfacePreparation, type AuthSurfacePreparation } from './authSurfacePreparation';
import { useAccountController } from './useAccountController';
import { useAccountCredentialController } from './useAccountCredentialController';
import { useCustomLoginController, type DiscourseAuthRedirectInput } from './useCustomLoginController';
import type { LoginWebViewFailureReason } from './credentialDiagnostics';
import { useNodeImageAuthController } from './useNodeImageAuthController';
import { invalidateLinuxDoCreditQueries, useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import { useStoreAccess } from './useStoreAccess';
import { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';
import { useNodeSeekCheckInController } from './useNodeSeekCheckInController';
import { useSessionController } from './useSessionController';
import { useLinuxDoReadingRuntime } from './useLinuxDoReadingRuntime';
import {
  linuxDoRecoveryScopeKey,
  useVerificationController,
  type LinuxDoRecoveryPanel
} from './useVerificationController';
import { useAccountVerification } from './useAccountVerification';
import { AccountHosts, type AccountHostsProps } from './AccountHosts';
import type { CleanAuthSubmitRequest } from './components/CleanAuthSubmitWebView';

type ReconcileAccountStatusOptions = Parameters<
  ReturnType<typeof useAccountStatusController>['reconcileAccountStatus']
>[1] & {
  completeOpenHandoff?: boolean | ((result: AccountReconcileResult) => boolean);
  onlyTickets?: readonly AuthSurfaceTicket[];
  untouchedLogin?: boolean;
};

type SiteLogoutScope = {
  request: CleanAuthSubmitRequest;
  trace: ReturnType<typeof beginDiagnosticTrace>;
  hadNodeSeekSession?: boolean;
  isCurrent: () => boolean;
  rollBackUnsentLogout: () => Promise<void>;
  resolve: () => void;
};

type SiteLogout = SiteLogoutScope &
  ({ phase: 'preparing' | 'awaiting-dispatch' | 'submitting' } | { phase: 'checking'; result: Stage2ResultMessage });

function useLogoutCheck(
  operation: SiteLogout | undefined,
  check: { current: (operation: Extract<SiteLogout, { phase: 'checking' }>) => Promise<void> }
) {
  useEffect(() => {
    if (operation?.phase === 'checking') void check.current(operation);
  }, [operation, check]);
}

const nodeSeekLoginCookies = ['session', 'connect.sid', 'sid'];

async function readNodeSeekSessionNames() {
  const cookies = await readManagedCookieHeader(sourceCatalog.nodeseek.baseUrl + '/');
  if (cookies.status === 'ok')
    return cookieNamesFromHeader(cookies.header).filter((name) => nodeSeekLoginCookies.includes(name));
}

type LinuxDoRecoveryRoute = { key: string; tab: boolean; reading: boolean };
type LinuxDoRecoveryNavigation = {
  getPublishedRoute: () => LinuxDoRecoveryRoute | undefined;
  getRoute: () => LinuxDoRecoveryRoute | undefined;
  hasRoute: (key: string) => boolean;
  subscribe: (listener: () => void) => () => void;
  tabBarHeight?: number;
};

const subscribeToNoRecoveryRoute = () => () => undefined;
let mediaRecheckSequence = 0;

function canRecheckReadSession(snapshot: SessionRuntimeSnapshot, epoch: number) {
  return snapshot.sessionEpoch === epoch && snapshot.sourceEnabled !== false && !snapshot.authSurfaceOpen;
}

function isConfirmedWritableSnapshot(snapshot: SessionRuntimeSnapshot) {
  return (
    snapshot.sourceEnabled !== false &&
    snapshot.authenticated &&
    snapshot.identityTrust === 'confirmed' &&
    !snapshot.authSurfaceOpen
  );
}

function isVerificationRequiredResult(result: AccountReconcileResult) {
  return result.status === 'unknown' && result.errorInfo.kind === 'verification-required';
}

function authSurfaceSource(surface: AuthSurface): SessionSite {
  if (surface === 'yaohuo-login') return 'yaohuo';
  return surface === 'nodeseek-login' || surface === 'nodeimage-auth' ? 'nodeseek' : 'linuxdo';
}

function isSameSessionScope(
  a: { identityKey: string; sessionEpoch: number },
  b: { identityKey: string; sessionEpoch: number }
) {
  return a.identityKey === b.identityKey && a.sessionEpoch === b.sessionEpoch;
}

function unknownReconcileResult(source: SessionSite, error: unknown): AccountReconcileResult {
  return {
    status: 'unknown',
    error: errorMessage(error),
    errorInfo: sourceErrorFromUnknown(source, error)
  };
}

function getCachedAccountSnapshot(source: SessionSite) {
  return appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source));
}

function readAccountSessionSnapshot(source: SessionSite) {
  return getCachedAccountSnapshot(source) || createAccountSessionSnapshot(source);
}

export function useAccountRuntime({
  appActive,
  beforeRequest,
  discourseAuthRedirect = null,
  enabledSources,
  fetcher,
  initialAuthDeepLinkSettled,
  isAccountCenterFocused,
  loginNavigation,
  notify,
  nodeSeekRecoveryThreshold,
  onInitialAuthDeepLinkSettled,
  openBrowserUrl,
  openUser,
  proxyEnabled,
  readCurrentNetworkProxyStatus,
  ready,
  recoveryNavigation,
  contentSourcesReady = ready,
  screen,
  webViewBlockMessage
}: {
  appActive: boolean;
  beforeRequest?: () => Promise<void>;
  contentSourcesReady?: boolean;
  discourseAuthRedirect?: DiscourseAuthRedirectInput | null;
  enabledSources: readonly Source[];
  fetcher: Fetcher;
  initialAuthDeepLinkSettled: boolean;
  isAccountCenterFocused?: () => boolean;
  loginNavigation: AccountHostsProps['loginNavigation'];
  notify: (message: string) => void;
  nodeSeekRecoveryThreshold: number;
  onInitialAuthDeepLinkSettled?: () => void;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  openUser: (
    user: Extract<AccountCenterCommand, { type: 'open-user' }>['user'],
    initialTab?: Extract<AccountCenterCommand, { type: 'open-user' }>['initialTab']
  ) => Promise<unknown>;
  proxyEnabled?: boolean;
  readCurrentNetworkProxyStatus?: () => CurrentNetworkProxyStatus;
  ready: boolean;
  recoveryNavigation?: LinuxDoRecoveryNavigation;
  screen: Screen;
  webViewBlockMessage: string;
}) {
  const enabledSourceMembershipKey = sourcesInCatalogOrder(enabledSources).join(',');
  const enabledSessionSources = useMemo(() => {
    const sources = enabledSourceMembershipKey.split(',');
    return sessionSources.filter((source) => sources.includes(source));
  }, [enabledSourceMembershipKey]);
  const enabledSourcesRef = useCommittedRef(enabledSources);
  const getEnabledSources = useCallback(() => enabledSourcesRef.current, [enabledSourcesRef]);
  const webViewRef = useRef<WebView>(null);
  const yaohuoDocumentRef = useRef<WebView>(null);
  const linuxDoWebViewRef = useRef<WebView>(null);
  const nodeSeekBrowserWebViewRef = useRef<WebView>(null);
  const linuxDoBrowserWebViewRef = useRef<WebView>(null);
  const nodeSeekLoginPanelRequestRef = useRef(0);
  const checkingRequestIdRef = useRef(0);
  const verificationAppActiveRef = useCommittedRef(appActive);
  const linuxDoWebViewSessionRef = useRef(0);
  const linuxDoWebViewMountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prepareAuthSurfaceOpenRef = useRef<(surface: AuthSurface) => boolean>(() => false);
  const credentialFailureHandlerRef = useRef<
    (site: CredentialSite, attempt: number, reason: LoginWebViewFailureReason) => void
  >(() => undefined);
  const credentialClearIntentHandlerRef = useRef<
    ReturnType<typeof useAccountCredentialController>['clearCredentialLoginIntent']
  >(() => undefined);
  const openCustomLoginRef = useRef<ReturnType<typeof useCustomLoginController>['openCustomLogin']>(() => false);
  const closeCustomLoginForSurfaceRef = useRef<(surface: AuthSurface, reason: AuthSurfaceCloseReason) => boolean>(
    () => false
  );
  const customLoginActiveSiteRef = useRef<SessionSite | null>(null);
  const webViewBlockMessageRef = useCommittedRef(webViewBlockMessage);
  const proxyEnabledRef = useCommittedRef(proxyEnabled);
  const readCurrentNetworkProxyStatusPropRef = useCommittedRef(readCurrentNetworkProxyStatus);
  const onInitialAuthDeepLinkSettledRef = useCommittedRef(onInitialAuthDeepLinkSettled);
  const beforeRequestRef = useCommittedRef(beforeRequest);
  const readLiveNetworkProxyStatus = useCallback((): CurrentNetworkProxyStatus => {
    if (readCurrentNetworkProxyStatusPropRef.current) {
      return readCurrentNetworkProxyStatusPropRef.current();
    }
    const blockMessage = webViewBlockMessageRef.current;
    return {
      mode: proxyEnabledRef.current ? 'proxy' : 'system',
      applyKind: blockMessage ? 'loading' : 'applied',
      blockMessage
    };
  }, [proxyEnabledRef, readCurrentNetworkProxyStatusPropRef, webViewBlockMessageRef]);
  const ensureNetworkProxyReadyForAuth = useCallback(
    () => (beforeRequestRef.current ? beforeRequestRef.current() : Promise.resolve()),
    [beforeRequestRef]
  );
  const notifyRef = useCommittedRef(notify);
  const {
    userAgents: { nodeseek: nodeSeekWebViewUserAgent, linuxdo: linuxDoWebViewUserAgent },
    getUserAgent,
    commitUserAgent,
    isSourceIdentityReady,
    isSourceIdentityFailed,
    isSourceIdentityRetrying,
    ready: sessionIdentityReady,
    error: sessionRestoreError,
    retry: retrySessionRestore
  } = useLocalIdentityRestore({ ready, enabledSources: enabledSessionSources, notify });
  const getNodeSeekUserAgent = useCallback(() => getUserAgent('nodeseek'), [getUserAgent]);
  const getLinuxDoUserAgent = useCallback(() => getUserAgent('linuxdo'), [getUserAgent]);
  const commitNodeSeekWebViewUserAgent = useCallback(
    (userAgent: string) => commitUserAgent('nodeseek', userAgent),
    [commitUserAgent]
  );
  const commitLinuxDoWebViewUserAgent = useCallback(
    (userAgent: string) => commitUserAgent('linuxdo', userAgent),
    [commitUserAgent]
  );
  const [loadingLoginPage, setLoadingLoginPage] = useState(true);
  const [loadingLinuxDoPage, setLoadingLinuxDoPage] = useState(true);
  const [linuxDoWebViewError, setLinuxDoWebViewError] = useState('');
  const [linuxDoWebViewKey, setLinuxDoWebViewKey] = useState(0);
  const [mountLinuxDoWebView, setMountLinuxDoWebView] = useState(false);
  const [recoveryPanel, setRecoveryPanel] = useState<LinuxDoRecoveryPanel>(() => ({
    phase: 'idle',
    dedicated: false,
    results: []
  }));
  const [linuxDoCookies] = useState(createLinuxDoCookieHandoff);
  useEffect(
    () => () => {
      linuxDoCookies.release();
    },
    [linuxDoCookies]
  );
  const [checking, setChecking] = useState(false);
  const handleCredentialLoginWebViewFailure = useCallback(
    (site: CredentialSite, attempt: number, reason: LoginWebViewFailureReason) =>
      credentialFailureHandlerRef.current(site, attempt, reason),
    []
  );
  const handleClearCredentialLoginIntent = useCallback((site: CredentialSite) => {
    credentialClearIntentHandlerRef.current(site);
  }, []);
  const forumSessionEpochsRef = useRef<ForumSessionEpochs>(initialForumSessionEpochs);
  const authSurfaceRegistryRef = useRef<ReturnType<typeof createAuthSurfaceRegistry>>(null);
  initializeRef(authSurfaceRegistryRef, createAuthSurfaceRegistry);
  const authSurfaceLifetimeRef = useRef<AbortController>(null);
  initializeRef(authSurfaceLifetimeRef, () => new AbortController());
  const siteLogoutSequence = useRef(0);
  const siteLogoutRef = useRef<Partial<Record<SessionSite, SiteLogout>>>({});
  const [siteLogouts, setSiteLogouts] = useState(siteLogoutRef.current);
  const isSiteRestoreFailed = useCallback(
    (source: SessionSite) => readAccountSessionSnapshot(source).restoreFailed || isSourceIdentityFailed(source),
    [isSourceIdentityFailed]
  );
  const authSurfaceBlockReason = useCallback(
    (source: SessionSite) => {
      if (siteLogoutRef.current[source]) return `正在退出 ${sourceCatalog[source].label}，请稍候。`;
      if (authSurfaceRegistryRef.current.active['site-verification']) return '网站验证尚未结束，请稍后重试。';
      if (isSiteRestoreFailed(source)) return `${sourceCatalog[source].label} 本地账号读取失败，请到账号中心重试读取。`;
      return null;
    },
    [isSiteRestoreFailed]
  );
  const canOpenAuthSurface = useCallback(
    (source: SessionSite) => !authSurfaceBlockReason(source),
    [authSurfaceBlockReason]
  );
  const commitSiteLogout = useCallback((value: SiteLogout) => {
    const next = { ...siteLogoutRef.current, [value.request.site]: value };
    siteLogoutRef.current = next;
    setSiteLogouts(next);
  }, []);
  const linuxDoLogout = siteLogouts.linuxdo;
  const authSurfacePreparationsRef = useRef<
    Partial<Record<SessionSite, AuthSurfacePreparation & { ticket: AuthSurfaceTicket; preserveOnCancel: boolean }>>
  >({});
  const [authSurfaceRevision, refreshAuthSurfaces] = useState(0);
  const bumpAuthSurfaces = useCallback(() => refreshAuthSurfaces((revision) => revision + 1), []);
  const visibleAuthSurface = authSurfaceRegistryRef.current.visible;
  const showLoginPanel = visibleAuthSurface === 'nodeseek-login';
  const showYaohuoLoginPanel = visibleAuthSurface === 'yaohuo-login';
  const showLinuxDoPanel = visibleAuthSurface === 'linuxdo-login';
  const linuxDoPanelOpen = showLinuxDoPanel || recoveryPanel.phase !== 'idle';
  const getPublishedRecoveryRoute = recoveryNavigation?.getPublishedRoute;
  const recoveryRoute = useSyncExternalStore(recoveryNavigation?.subscribe ?? subscribeToNoRecoveryRoute, () => {
    const route = getPublishedRecoveryRoute?.();
    return recoveryPanel.routeKey || route?.reading ? route : undefined;
  });
  const tabBarHeight = recoveryNavigation?.tabBarHeight;
  const inlineRecovery = recoveryPanel.routeKey
    ? {
        presented: recoveryRoute?.key === recoveryPanel.routeKey && (!recoveryRoute.tab || tabBarHeight !== undefined),
        bottom: recoveryRoute?.tab ? tabBarHeight : undefined
      }
    : undefined;
  const linuxDoPanelVisible = linuxDoPanelOpen && (!inlineRecovery || inlineRecovery.presented);
  const showNodeImagePanel = visibleAuthSurface === 'nodeimage-auth';
  const showLinuxDoCreditPanel = visibleAuthSurface === 'linuxdo-credit';
  const showStorePanel = visibleAuthSurface === 'linuxdo-store';
  const [loginUnmountWaiters] = useState(() => ({ nodeseek: new Set<() => void>(), yaohuo: new Set<() => void>() }));
  const releaseLoginUnmountWaiters = useCallback(
    (source: 'nodeseek' | 'yaohuo') => {
      const waiters = loginUnmountWaiters[source];
      waiters.forEach((resolve) => resolve());
      waiters.clear();
    },
    [loginUnmountWaiters]
  );
  useLayoutEffect(() => {
    if (!showLoginPanel || authSurfaceRegistryRef.current.active['nodeseek-login']?.phase === 'open')
      releaseLoginUnmountWaiters('nodeseek');
    if (!showYaohuoLoginPanel || authSurfaceRegistryRef.current.active['yaohuo-login']?.phase === 'open')
      releaseLoginUnmountWaiters('yaohuo');
  }, [authSurfaceRevision, releaseLoginUnmountWaiters, showLoginPanel, showYaohuoLoginPanel]);
  useEffect(
    () => () => {
      releaseLoginUnmountWaiters('nodeseek');
      releaseLoginUnmountWaiters('yaohuo');
    },
    [releaseLoginUnmountWaiters]
  );
  const awaitLoginUnmount = useCallback(
    (source: 'nodeseek' | 'yaohuo') =>
      (source === 'nodeseek' ? webViewRef : yaohuoDocumentRef).current
        ? new Promise<void>((resolve) => loginUnmountWaiters[source].add(resolve))
        : Promise.resolve(),
    [loginUnmountWaiters, webViewRef, yaohuoDocumentRef]
  );
  const authSurfaceVisible = useCallback(
    (surface: AuthSurface) => isAuthSurfaceVisible(authSurfaceRegistryRef.current, surface),
    []
  );
  const {
    checking: nodeSeekChecking,
    pending: hasPendingNodeSeekRecovery,
    request: requestNodeSeekRecovery,
    begin: beginNodeSeekRecoveryCheck,
    owns: ownsNodeSeekRecoveryCheck,
    beginResume: beginNodeSeekRecoveryResume,
    resumeScope: nodeSeekRecoveryResumeScope,
    settle: settleNodeSeekRecoveryCheck,
    clear: clearNodeSeekRecovery
  } = useNodeSeekRecoveryIntent();
  const cancelLoginPanelCheck = useCallback(() => {
    if (!settleNodeSeekRecoveryCheck()) return;
    ++checkingRequestIdRef.current;
    setChecking(false);
  }, [settleNodeSeekRecoveryCheck]);
  const beginAccountIdentityCheckRef = useRef<(source: SessionSite, surfaceGeneration?: number) => void>(
    () => undefined
  );
  const reconcileAccountStatusRef = useRef<
    (source: SessionSite, options?: ReconcileAccountStatusOptions) => Promise<AccountReconcileResult>
  >(async () => ({ status: 'stale' }));
  const applyAccountSessionEventRef = useRef<(event: ScopedSiteSessionEvent) => boolean>(() => false);
  const readSessionRuntimeSnapshot = useCallback(
    (source: SessionSite, sourceEnabled = enabledSourcesRef.current.includes(source)): SessionRuntimeSnapshot => {
      const account = readAccountSessionSnapshot(source);
      const access = accountSessionAccess(account);
      return {
        source,
        authenticated: access.authenticated,
        authSurfaceOpen:
          sourceEnabled &&
          (siteLogoutRef.current[source] !== undefined ||
            account.handoffPending === true ||
            hasAuthSurfaceBarrierForSource(authSurfaceRegistryRef.current, source)),
        identityKey: access.identityKey,
        identityTrust: isSourceIdentityReady(source) ? access.identityTrust : 'unknown',
        sessionEpoch: forumSessionEpochsRef.current[source],
        sourceEnabled
      };
    },
    [enabledSourcesRef, isSourceIdentityReady]
  );
  const canReadDuringHandoff = useCallback(
    (snapshot: SessionRuntimeSnapshot) => {
      if (!snapshot.authSurfaceOpen) return false;
      // The read-only Yaohuo document must not change the query scope of the
      // current visit. Writes still require the verification ticket to close.
      if (snapshot.source === 'yaohuo') {
        const ticket = authSurfaceRegistryRef.current.active['site-verification'];
        return (
          ticket?.source === 'yaohuo' && snapshot.identityTrust === 'confirmed' && isSameSessionScope(ticket, snapshot)
        );
      }
      if (snapshot.source !== 'nodeseek') return false;
      const foregroundRead = nodeSeekRecoveryResumeScope();
      if (!foregroundRead) return false;
      const surface = authSurfaceRegistryRef.current.active['nodeseek-login'];
      return (
        snapshot.sourceEnabled === true &&
        snapshot.identityTrust === 'confirmed' &&
        verificationAppActiveRef.current &&
        isSameSessionScope(foregroundRead, snapshot) &&
        surface?.phase === 'open' &&
        surface.generation === foregroundRead.surfaceGeneration &&
        authSurfaceVisible('nodeseek-login')
      );
    },
    [authSurfaceVisible, nodeSeekRecoveryResumeScope, verificationAppActiveRef]
  );
  const readForegroundSessionSnapshot = useCallback(
    (source: SessionSite): ForumReadSession => {
      const snapshot = readSessionRuntimeSnapshot(source);
      return canReadDuringHandoff(snapshot) ? { ...snapshot, foregroundReadDuringHandoff: true } : snapshot;
    },
    [canReadDuringHandoff, readSessionRuntimeSnapshot]
  );
  const notificationPrivateAccessAllowed = useCallback(
    (source: SessionSite, identityKey: string, access: NotificationSessionAccess) => {
      const snapshot = readSessionRuntimeSnapshot(source);
      return (
        snapshot.sourceEnabled !== false &&
        snapshot.authenticated &&
        snapshot.identityTrust === 'confirmed' &&
        snapshot.identityKey === identityKey &&
        (!snapshot.authSurfaceOpen || (access === 'foreground-read' && canReadDuringHandoff(snapshot)))
      );
    },
    [canReadDuringHandoff, readSessionRuntimeSnapshot]
  );
  const getLinuxDoRecoveryScope = useCallback(() => {
    const runtime = readSessionRuntimeSnapshot('linuxdo');
    const surface = authSurfaceRegistryRef.current.active['linuxdo-login'];
    if (surface?.phase !== 'open' || surface.identityKey !== runtime.identityKey)
      return linuxDoRecoveryScopeKey(runtime);
    // Holding private access after a failed write does not retire a retry for the same identity.
    const snapshot = getCachedAccountSnapshot('linuxdo');
    return linuxDoRecoveryScopeKey(
      snapshot?.handoffPending ? { ...runtime, identityTrust: snapshot.identityTrust } : runtime
    );
  }, [readSessionRuntimeSnapshot]);
  const refreshAnonymousUserAgent = useCallback(
    async (source: SessionSite, ownsSession: () => boolean) => {
      if (source === 'yaohuo') return;
      const previous = getUserAgent(source);
      if (!previous) return;
      const current = () => ownsSession() && getUserAgent(source) === previous;
      // Explicit logout clears login cookies but can leave a valid website challenge clearance.
      // An unavailable provider or cookie store must not break login or undo a successful logout.
      const next = await withAbortableTimeout(
        async (signal) => {
          const agent = sanitizeWebViewUserAgent(await getDefaultAndroidWebViewUserAgent());
          if (!agent || agent === previous || signal.aborted || !current()) return;
          const cookies = await readManagedCookieHeader(sourceCatalog[source].baseUrl + '/');
          if (cookies.status !== 'ok') return;
          const names = cookieNamesFromHeader(cookies.header);
          const login = source === 'linuxdo' ? ['_t'] : nodeSeekLoginCookies;
          if (names.includes('cf_clearance') || names.some((name) => login.includes(name))) return;
          return agent;
        },
        { timeoutMs: 5000 }
      ).catch(() => undefined);
      if (next && current()) commitUserAgent(source, next);
    },
    [commitUserAgent, getUserAgent]
  );
  const prepareAnonymousBrowser = useCallback(
    (account: SessionRuntimeSnapshot, ready: Promise<void>, isPreparing: () => boolean) => {
      const { source, sessionEpoch } = account;
      if (
        source === 'yaohuo' ||
        !getUserAgent(source) ||
        account.authSurfaceOpen ||
        account.authenticated ||
        readAccountSessionSnapshot(source).currentUser
      )
        return ready;
      const owner = authSurfaceLifetimeRef.current.signal;
      const ownsDocument = () =>
        !owner.aborted &&
        enabledSourcesRef.current.includes(source) &&
        forumSessionEpochsRef.current[source] === sessionEpoch &&
        isPreparing();
      return ready.then(() => (ownsDocument() ? refreshAnonymousUserAgent(source, ownsDocument) : undefined));
    },
    [enabledSourcesRef, getUserAgent, refreshAnonymousUserAgent]
  );
  const isTicketOpen = useCallback(({ surface, generation }: AuthSurfaceTicket) => {
    const active = authSurfaceRegistryRef.current.active[surface];
    return active?.phase === 'open' && active.generation === generation;
  }, []);
  const getWebViewPreparation = useCallback(
    (source: SessionSite) => {
      const preparation = authSurfacePreparationsRef.current[source];
      return preparation && isTicketOpen(preparation.ticket) ? preparation : undefined;
    },
    [isTicketOpen]
  );
  const watchAuthSurfacePreparation = useCallback(
    (preparation: AuthSurfacePreparation & { ticket: AuthSurfaceTicket }, owner: AbortSignal) => {
      const { source, surface } = preparation.ticket;
      const isCurrent = () =>
        !owner.aborted &&
        authSurfaceLifetimeRef.current.signal === owner &&
        getWebViewPreparation(source) === preparation;
      void preparation.promise.then(
        () => {
          if (!isCurrent()) return;
          preparation.prepared();
          bumpAuthSurfaces();
        },
        () => {
          preparation.failed('登录会话保存失败，请关闭后重试');
          if (!isCurrent()) return;
          if (surface === `${source}-login`) credentialClearIntentHandlerRef.current(source, 'storage_error');
          bumpAuthSurfaces();
          notifyRef.current(preparation.error);
        }
      );
    },
    [bumpAuthSurfaces, getWebViewPreparation, notifyRef]
  );
  useLayoutEffect(() => {
    const previousOwner = authSurfaceLifetimeRef.current.signal;
    if (previousOwner.aborted) {
      authSurfaceLifetimeRef.current = new AbortController();
      const owner = authSurfaceLifetimeRef.current.signal;
      const registry = authSurfaceRegistryRef.current;
      for (const source of sessionSources) {
        const preparation = getWebViewPreparation(source);
        if (preparation && !preparation.ready && !preparation.error && enabledSourcesRef.current.includes(source))
          watchAuthSurfacePreparation(preparation, owner);
      }
      if (
        enabledSourcesRef.current.includes('linuxdo') &&
        (hasAuthSurfaceBarrierForSource(registry, 'linuxdo') ||
          registry.visible === 'linuxdo-login' ||
          registry.visible === 'linuxdo-credit')
      )
        linuxDoCookies.adoptPreparation(previousOwner, owner);
    }
    const owner = authSurfaceLifetimeRef.current;
    return () => {
      owner.abort();
      for (const operation of Object.values(siteLogoutRef.current)) operation.resolve();
    };
  }, [enabledSourcesRef, getWebViewPreparation, linuxDoCookies, watchAuthSurfacePreparation]);
  const beginAuthSurfaceTicket = useCallback(
    (surface: AuthSurface, source: SessionSite, checkIdentity = true, visible = true) => {
      const account = readSessionRuntimeSnapshot(source);
      const open = authSurfaceRegistryRef.current.active[surface]?.phase === 'open';
      const alreadyOpen = open && isAuthSurfaceVisible(authSurfaceRegistryRef.current, surface);
      const activePreparation = alreadyOpen ? getWebViewPreparation(source) : undefined;
      const existingPreparation = activePreparation?.ticket.surface === surface ? activePreparation : undefined;
      if (existingPreparation?.reusable && !existingPreparation.error) {
        // The previous login document may already have changed the shared cookies.
        existingPreparation.preserveOnCancel = false;
        if (checkIdentity) beginAccountIdentityCheckRef.current(source, existingPreparation.ticket.generation);
        bumpAuthSurfaces();
        return existingPreparation.ticket;
      }
      const inheritedAdmission = existingPreparation?.reusable === true && existingPreparation.ready;
      if (source === 'linuxdo' && !open) linuxDoCookies.invalidateBarrier();
      const ticket = beginAuthSurface(
        authSurfaceRegistryRef.current,
        {
          source,
          surface,
          identityKey: account.identityKey,
          sessionEpoch: forumSessionEpochsRef.current[source]
        },
        visible
      );
      const owner = authSurfaceLifetimeRef.current.signal;
      const preparation = Object.assign(
        createAuthSurfacePreparation(
          inheritedAdmission,
          prepareAnonymousBrowser(account, markAccountSessionHandoffPending(source), () => isTicketOpen(ticket))
        ),
        {
          ticket,
          preserveOnCancel:
            (surface === source + '-login' || surface === 'linuxdo-store') &&
            !account.authSurfaceOpen &&
            account.identityTrust !== 'unknown'
        }
      );
      authSurfacePreparationsRef.current[source] = preparation;
      watchAuthSurfacePreparation(preparation, owner);
      bumpAuthSurfaces();
      if (checkIdentity) beginAccountIdentityCheckRef.current(source, ticket.generation);
      return ticket;
    },
    [
      bumpAuthSurfaces,
      getWebViewPreparation,
      isTicketOpen,
      linuxDoCookies,
      prepareAnonymousBrowser,
      readSessionRuntimeSnapshot,
      watchAuthSurfacePreparation
    ]
  );
  const hasOpenLinuxDoSurface = useCallback(
    () => siteLogoutRef.current.linuxdo !== undefined || hasOpenAuthDocument(authSurfaceRegistryRef.current, 'linuxdo'),
    []
  );
  const releaseAuthSurfaceTickets = useCallback(
    (tickets: readonly AuthSurfaceTicket[]) => {
      let released = false;
      for (const ticket of tickets) {
        if (releaseAuthSurface(authSurfaceRegistryRef.current, ticket.surface, ticket.generation)) released = true;
      }
      if (released) bumpAuthSurfaces();
    },
    [bumpAuthSurfaces]
  );
  const setLinuxDoBarrier = useCallback(
    (
      blocked: boolean,
      reason: Parameters<typeof setLinuxDoCookieResponseBarrier>[1],
      {
        generation = linuxDoCookies.barrierGeneration,
        surfaceGeneration = authSurfaceRegistryRef.current.generation,
        parentTraceId
      }: { generation?: number; surfaceGeneration?: number; parentTraceId?: string } = {}
    ) => {
      const owner = authSurfaceLifetimeRef.current.signal;
      const apply = (trigger: typeof reason) =>
        setLinuxDoCookieResponseBarrier(blocked, trigger, surfaceGeneration, undefined, parentTraceId);
      if (blocked) {
        // Startup can reassert the barrier for a surface whose pending preparation still owns it.
        if (reason !== 'startup' || !enabledSourcesRef.current.includes('linuxdo')) linuxDoCookies.invalidateBarrier();
        return apply(reason);
      }
      return linuxDoCookies.releaseBarrier({
        generation,
        reason,
        apply,
        isCurrent: () =>
          !owner.aborted &&
          authSurfaceLifetimeRef.current.signal === owner &&
          enabledSourcesRef.current.includes('linuxdo') &&
          linuxDoCookies.barrierGeneration === generation
      });
    },
    [enabledSourcesRef, linuxDoCookies]
  );
  const handoffLinuxDoCookies = useCallback(
    (parentTraceId?: string): Promise<void> => {
      const surfaceGeneration = authSurfaceRegistryRef.current.generation;
      return linuxDoCookies.close((generation) =>
        setLinuxDoBarrier(!enabledSourcesRef.current.includes('linuxdo'), 'surface-close', {
          generation,
          surfaceGeneration,
          parentTraceId
        })
      );
    },
    [enabledSourcesRef, linuxDoCookies, setLinuxDoBarrier]
  );
  const notifyLinuxDoHandoffError = useCallback(
    (error: unknown) => {
      if (!isCancelledError(error)) notifyRef.current('登录会话交接未完成，请刷新账号页面重试。');
    },
    [notifyRef]
  );
  const readingVerificationRef = useRef<(recovery: LinuxDoReadingRecovery) => void>(() => undefined);
  const showUnresolvedHandoff = useCallback(() => {
    if (!authSurfaceLifetimeRef.current.signal.aborted) bumpAuthSurfaces();
  }, [bumpAuthSurfaces]);
  const finishAuthSurfaceTicket = useCallback(
    (
      surface: AuthSurface,
      reason: AuthSurfaceCloseReason,
      options?: AuthSurfaceHandoff & {
        parentTraceId?: string;
        onVerificationRequired?: (ticket: AuthSurfaceTicket) => boolean;
        untouchedLogin?: boolean;
        recheckPrevious?: true;
      }
    ) => {
      const wasVisible = isAuthSurfaceVisible(authSurfaceRegistryRef.current, surface);
      const ticket = finishAuthSurface(authSurfaceRegistryRef.current, surface, reason, true, {
        handoffOwner: options?.handoffOwner
      });
      if (!ticket && !wasVisible) return null;
      bumpAuthSurfaces();
      if (!ticket?.shouldReconcile) {
        if (surface.startsWith('linuxdo-'))
          void handoffLinuxDoCookies(options?.parentTraceId).catch(notifyLinuxDoHandoffError);
        return null;
      }
      const reconciliation = trackAuthReconciliation(
        authSurfaceRegistryRef.current,
        ticket.source,
        Promise.resolve()
          .then(() =>
            authSurfaceRegistryRef.current.active[surface]?.generation === ticket.generation &&
            !hasOpenAuthDocument(authSurfaceRegistryRef.current, ticket.source)
              ? reconcileAccountStatusRef.current(ticket.source, {
                  surfaceGeneration: ticket.generation,
                  ...(options?.recheckPrevious && { previousLinuxDoAccount: ticket.identityKey }),
                  untouchedLogin: options?.untouchedLogin
                })
              : ({ status: 'stale' } as const)
          )
          .catch((error): AccountReconcileResult =>
            isCancelledError(error) ? { status: 'stale' } : unknownReconcileResult(ticket.source, error)
          ),
        showUnresolvedHandoff
      );
      void reconciliation.then((result) => {
        if (result.status === 'changed') {
          const username =
            result.session?.currentUser?.displayName || result.session?.currentUser?.username || '新账号';
          notify(`已切换为 ${username}，正在刷新该站数据`);
        } else if (result.status === 'anonymous' && ticket.identityKey !== `${ticket.source}:anonymous`) {
          notify('已退出登录，已切换为匿名模式');
        } else if (result.status === 'unknown') {
          if (result.errorInfo.kind === 'verification-required' && options?.onVerificationRequired?.(ticket)) return;
          notify('登录状态暂时无法确认；写入已暂停，可稍后重试账号核对');
        }
      });
      return reconciliation;
    },
    [bumpAuthSurfaces, handoffLinuxDoCookies, notify, notifyLinuxDoHandoffError, showUnresolvedHandoff]
  );
  const handleSiteSessionEvent = useCallback((event: ScopedSiteSessionEvent) => {
    applyAccountSessionEventRef.current(event);
  }, []);
  const linuxDoReadRecheck = useRef<{
    epoch: number;
    identityKey: string | undefined;
    finished: ReturnType<typeof Promise.withResolvers<void>>;
  } | null>(null);
  const pendingLinuxDoReadRecheck = useCallback((epoch: number, identityKey: string | undefined) => {
    const pending = linuxDoReadRecheck.current;
    return pending?.epoch === epoch && pending.identityKey === identityKey ? pending.finished.promise : undefined;
  }, []);
  const requestAccountRecheck = useCallback<RequestAccountRecheck>(
    async (source, requestSessionEpoch, parentTraceId) => {
      const current = readSessionRuntimeSnapshot(source);
      if (
        (source !== 'linuxdo' && source !== 'nodeseek') ||
        !current.authenticated ||
        !canRecheckReadSession(current, requestSessionEpoch) ||
        (current.identityTrust !== 'confirmed' && !getCachedAccountSnapshot(source)?.logoutPending)
      )
        return false;
      const stillOwnsReadSession = () => {
        const snapshot = readSessionRuntimeSnapshot(source);
        return canRecheckReadSession(snapshot, requestSessionEpoch) && snapshot.identityKey === current.identityKey;
      };
      try {
        const result = await reconcileAccountStatusRef.current(source, {
          parentTraceId,
          ...(source === 'linuxdo'
            ? {
                prepareReadRecheck: () => {
                  if (!stillOwnsReadSession()) throw new CancelledError();
                  const owner = requestSessionEpoch + ':' + ++mediaRecheckSequence;
                  const finished = Promise.withResolvers<void>();
                  const recheck = { epoch: requestSessionEpoch, identityKey: current.identityKey, finished };
                  linuxDoReadRecheck.current = recheck;
                  return {
                    ready: setLinuxDoMediaRecheck(owner, true),
                    release: async () => {
                      await setLinuxDoMediaRecheck(owner, false).catch(() => undefined);
                      if (linuxDoReadRecheck.current === recheck) linuxDoReadRecheck.current = null;
                      finished.resolve();
                    }
                  };
                }
              }
            : {})
        });
        return result.status === 'same' && stillOwnsReadSession();
      } catch {
        notify(`${sourceCatalog[source].label} 登录状态暂时无法确认，请稍后重试账号核对`);
        return false;
      }
    },
    [notify, readSessionRuntimeSnapshot]
  );

  const handleSessionExpired = useCallback(
    (source: SessionSite, requestSessionEpoch: number) => {
      if (source === 'linuxdo') {
        void requestAccountRecheck(source, requestSessionEpoch);
        return;
      }
      const current = readSessionRuntimeSnapshot(source);
      if (
        !current.authenticated ||
        current.identityTrust !== 'confirmed' ||
        !canRecheckReadSession(current, requestSessionEpoch)
      )
        return;
      applyAccountSessionEventRef.current({ site: source, type: 'login-expired', message: '登录状态已失效' });
    },
    [readSessionRuntimeSnapshot, requestAccountRecheck]
  );
  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('linuxDoLoginCookieDeleted', () => {
      void requestAccountRecheck('linuxdo', readSessionRuntimeSnapshot('linuxdo').sessionEpoch);
    });
    return () => subscription.remove();
  }, [readSessionRuntimeSnapshot, requestAccountRecheck]);

  const session = useSessionController({
    refreshAnonymousUserAgent,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    defaultFetcher: fetcher,
    forumSessionEpochsRef,
    linuxDoBrowserWebViewRef,
    nodeSeekBrowserWebViewRef,
    nodeSeekRecoveryThreshold,
    notify,
    onSiteSessionEvent: handleSiteSessionEvent
  });
  const linuxDoReadingSnapshot = useCallback(() => {
    const snapshot = readSessionRuntimeSnapshot('linuxdo');
    return pendingLinuxDoReadRecheck(snapshot.sessionEpoch, snapshot.identityKey)
      ? { ...snapshot, authSurfaceOpen: true }
      : snapshot;
  }, [pendingLinuxDoReadRecheck, readSessionRuntimeSnapshot]);
  const linuxDoReadingExpired = useCallback(
    (epoch: number) => handleSessionExpired('linuxdo', epoch),
    [handleSessionExpired]
  );
  const reading = useLinuxDoReadingRuntime({
    appActive,
    verificationVisible: linuxDoPanelOpen,
    fetcher: session.forumFetchWithWebViewFallback,
    snapshot: linuxDoReadingSnapshot,
    userAgent: getLinuxDoUserAgent,
    onSessionExpired: linuxDoReadingExpired,
    requestAccountRecheck,
    requestVerification: (recovery) => readingVerificationRef.current(recovery)
  });
  const readGateway = useMemo(
    () =>
      createReadGateway({
        reading,
        anonymousFetcher: fetcher,
        beforeRequest,
        fetcher: session.forumFetchWithWebViewFallback,
        getEnabledSources,
        linuxDoUserAgent: getLinuxDoUserAgent,
        nodeSeekUserAgent: getNodeSeekUserAgent,
        onSessionExpired: handleSessionExpired,
        requestAccountRecheck,
        pendingLinuxDoReadRecheck,
        readSessionRuntimeSnapshot: readForegroundSessionSnapshot
      }),
    [
      reading,
      fetcher,
      beforeRequest,
      session.forumFetchWithWebViewFallback,
      getEnabledSources,
      getLinuxDoUserAgent,
      getNodeSeekUserAgent,
      handleSessionExpired,
      requestAccountRecheck,
      pendingLinuxDoReadRecheck,
      readForegroundSessionSnapshot
    ]
  );
  const commitAccountStatusChange = session.commitAccountStatusChange;
  const cancelLinuxDoBrowserHandoff = session.cancelLinuxDoBrowserHandoff;
  const handleAccountStatusChanged = useCallback(
    (source: SessionSite) => {
      commitAccountStatusChange(source);
      if (source === 'linuxdo') {
        cancelLinuxDoBrowserHandoff();
        const nativeOwnsCookies = linuxDoCookies.cancelHandoff();
        void setLinuxDoBarrier(
          !enabledSourcesRef.current.includes('linuxdo') || (hasOpenLinuxDoSurface() && !nativeOwnsCookies),
          'identity-change'
        ).catch(notifyLinuxDoHandoffError);
      }
    },
    [
      notifyLinuxDoHandoffError,
      commitAccountStatusChange,
      cancelLinuxDoBrowserHandoff,
      enabledSourcesRef,
      hasOpenLinuxDoSurface,
      linuxDoCookies,
      setLinuxDoBarrier
    ]
  );
  const { clearManagedLoginState } = session;
  const accountActivity = (source: SessionSite) => {
    if (isSourceIdentityRetrying(source)) return 'restore-retrying';
    if (isSourceIdentityFailed(source)) return 'restore-failed';
    if (siteLogouts[source]) return 'logout';
    if (needsAccountHandoff(authSurfaceRegistryRef.current, source)) return 'handoff';
  };
  const status = useAccountStatusController({
    accountActivity,
    isAuthSurfaceOpen: (source) => readSessionRuntimeSnapshot(source).authSurfaceOpen,
    isSourceIdentityReady,
    onNodeSeekHomepage: useCallback((overview: NodeSeekAccountOverview) => {
      appQueryClient.setQueryData(
        forumQueryKeys.nodeSeekHomepage(overview.userId, forumSessionEpochsRef.current.nodeseek),
        overview
      );
    }, []),
    enabledSources: enabledSessionSources,
    enabledSourcesReady: sessionIdentityReady,
    fetcher: session.forumFetchWithWebViewFallback,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    notify,
    onAccountStatusChanged: handleAccountStatusChanged
  });
  const startupRestoreError = sessionRestoreError || (status.restoreFailed ? '本机账号记录读取失败，请重试' : '');
  const { retryStoredAccounts, retryStoredSite } = status;
  const retryStartupRestore = useCallback(() => {
    retrySessionRestore();
    retryStoredAccounts();
  }, [retrySessionRestore, retryStoredAccounts]);
  const reconcileAccountStatusBase = status.reconcileAccountStatus;
  const settleAccountSessionHandoff = status.settleAccountSessionHandoff;
  const runAccountReconciliation = useCallback(
    async (source: SessionSite, options?: ReconcileAccountStatusOptions): Promise<AccountReconcileResult> => {
      if (!enabledSourcesRef.current.includes(source)) return { status: 'stale' };
      if (
        siteLogoutRef.current[source] !== undefined ||
        authSurfaceRegistryRef.current.active['site-verification']?.source === source
      )
        return { status: 'stale' };
      if (readAccountSessionSnapshot(source).restoreFailed || !isSourceIdentityReady(source) || !status.hydrated) {
        return unknownReconcileResult(source, new Error('本地登录身份尚未就绪，请稍后重试'));
      }
      const completion = options?.completeOpenHandoff;
      const acceptLogin = typeof completion === 'function' ? completion : undefined;
      const ownsOpenHandoff = () => Boolean(acceptLogin) === (customLoginActiveSiteRef.current === source);
      const claim = claimAuthSurfaceReconciliation(authSurfaceRegistryRef.current, source, {
        onlyTickets: options?.onlyTickets,
        open:
          completion && ownsOpenHandoff()
            ? { surface: acceptLogin ? `${source}-login` : undefined, generation: options?.surfaceGeneration }
            : undefined
      });
      const { tickets, openHandoff, canComplete: canCompleteHandoff } = claim;
      if (acceptLogin && !openHandoff) return { status: 'stale' };
      const needsHandoff = source === 'linuxdo' && (tickets.length > 0 || Boolean(openHandoff));
      const needsLoginUnmount = source !== 'linuxdo' && tickets.some((ticket) => ticket.surface === source + '-login');
      let cookieGeneration = linuxDoCookies.barrierGeneration;
      const preparation = authSurfacePreparationsRef.current[source];
      const owner = authSurfaceLifetimeRef.current.signal;
      const isCurrent = () =>
        !owner.aborted &&
        enabledSourcesRef.current.includes(source) &&
        authSurfacePreparationsRef.current[source] === preparation &&
        (!openHandoff || ownsOpenHandoff()) &&
        claim.isCurrent();
      const ownsDocuments = () =>
        isCurrent() &&
        !siteLogoutRef.current[source] &&
        !hasOpenAuthDocument(authSurfaceRegistryRef.current, source, openHandoff) &&
        (source !== 'linuxdo' || linuxDoCookies.barrierGeneration === cookieGeneration);
      const handoffClaimedCookies = () => {
        if (!ownsDocuments()) throw new CancelledError();
        return handoffLinuxDoCookies();
      };
      const canRetryCookieRelease = () =>
        source === 'linuxdo' &&
        isCurrent() &&
        linuxDoCookies.barrierGeneration === cookieGeneration &&
        !hasOpenLinuxDoSurface();
      const retryCookieRelease =
        !needsHandoff && canRetryCookieRelease() && linuxDoCookies.hasUnconfirmedRelease(cookieGeneration);
      let result: AccountReconcileResult;
      try {
        if (!isCurrent()) return { status: 'stale' };
        const untouchedTicket =
          options?.untouchedLogin && tickets.length === 1 && preparation?.preserveOnCancel
            ? tickets.find(
                (ticket) =>
                  ticket.surface === preparation.ticket.surface && ticket.generation === preparation.ticket.generation
              )
            : undefined;
        if (untouchedTicket && needsHandoff) {
          await linuxDoCookies.settlePreparation();
          await handoffClaimedCookies();
        }
        if (!isCurrent()) return { status: 'stale' };
        const snapshot = untouchedTicket ? getCachedAccountSnapshot(source) : undefined;
        const access = snapshot && accountSessionAccess(snapshot);
        if (
          snapshot &&
          access &&
          access.identityTrust !== 'unknown' &&
          access.identityKey === untouchedTicket?.identityKey &&
          forumSessionEpochsRef.current[source] === untouchedTicket.sessionEpoch &&
          canCompleteHandoff()
        ) {
          result = { status: access.authenticated ? 'same' : 'anonymous', session: snapshot };
        } else
          result = await reconcileAccountStatusBase(source, {
            ...options,
            clearPendingLogout: async (ownsProbe) => {
              const current = () => ownsProbe() && isCurrent() && !openHandoff && canCompleteHandoff();
              if (!current()) return false;
              if (source === 'linuxdo') {
                cancelLinuxDoBrowserHandoff();
                linuxDoCookies.invalidateBarrier();
                cookieGeneration = linuxDoCookies.barrierGeneration;
              }
              const clearingGeneration = linuxDoCookies.barrierGeneration;
              try {
                return await clearManagedLoginState(source, current);
              } finally {
                if (
                  source === 'linuxdo' &&
                  clearingGeneration === linuxDoCookies.barrierGeneration &&
                  isCurrent() &&
                  canCompleteHandoff() &&
                  !hasOpenLinuxDoSurface()
                )
                  await handoffLinuxDoCookies();
              }
            },
            ...(needsHandoff || needsLoginUnmount || retryCookieRelease
              ? {
                  beforeProbe: async () => {
                    if (needsHandoff) await handoffClaimedCookies();
                    else if (needsLoginUnmount) await awaitLoginUnmount(source);
                    else {
                      if (!canRetryCookieRelease()) throw new CancelledError();
                      await linuxDoCookies.retryRelease(cookieGeneration).catch((error: unknown) => {
                        if (!canRetryCookieRelease()) throw new CancelledError();
                        throw error;
                      });
                      if (!canRetryCookieRelease()) throw new CancelledError();
                      await options?.beforeProbe?.();
                    }
                    if (!isCurrent()) throw new CancelledError();
                  }
                }
              : {})
          });
        if (!('session' in result)) return isCurrent() ? result : { status: 'stale' };
        if (needsHandoff) await handoffClaimedCookies();
        if (!isCurrent()) return { status: 'stale' };
      } catch (error) {
        return isCancelledError(error) || !isCurrent() ? { status: 'stale' } : unknownReconcileResult(source, error);
      }
      if (acceptLogin && !acceptLogin(result)) return result;
      const snapshot = getCachedAccountSnapshot(source);
      if (
        acceptLogin &&
        (!canCompleteHandoff() ||
          !snapshot ||
          accountSessionIdentityKey(snapshot) !== accountSessionIdentityKey(result.session))
      ) {
        return { status: 'stale' };
      }
      if (
        canCompleteHandoff() &&
        !(result.status === 'anonymous' && options?.publishAnonymous === false) &&
        (preparation?.pending || snapshot?.handoffPending)
      ) {
        const ownsHandoff = () => ownsDocuments() && canCompleteHandoff() && (!acceptLogin || acceptLogin(result));
        const ownsSnapshot = () => ownsHandoff() && getCachedAccountSnapshot(source) === snapshot;
        // A replacement surface needs its own marker once this save can clear the current one.
        preparation?.settling();
        const persisted = snapshot && (await saveAccountSessionSnapshot(snapshot, ownsSnapshot).catch(() => false));
        if (!ownsHandoff()) return { status: 'stale' };
        const committed = getCachedAccountSnapshot(source);
        const alreadyCommitted =
          !!snapshot &&
          !!committed &&
          !committed.handoffPending &&
          !preparation?.pending &&
          accountSessionAccess(snapshot).identityKey === accountSessionAccess(committed).identityKey;
        if (committed !== snapshot && !alreadyCommitted) return { status: 'stale' };
        if (!persisted && !alreadyCommitted) {
          const error = new Error('登录会话交接未能保存，请刷新账号页面重试');
          settleAccountSessionHandoff(source, error.message);
          return {
            status: 'unknown',
            error: error.message,
            errorInfo: { ...sourceErrorFromUnknown(source, error), reason: 'account_handoff_storage' }
          };
        }
        if (!alreadyCommitted) {
          if (preparation) preparation.persisted();
          settleAccountSessionHandoff(source);
        }
      }
      if (tickets.length && !ownsDocuments()) return { status: 'stale' };
      releaseAuthSurfaceTickets(tickets);
      return result;
    },
    [
      awaitLoginUnmount,
      cancelLinuxDoBrowserHandoff,
      clearManagedLoginState,
      enabledSourcesRef,
      handoffLinuxDoCookies,
      hasOpenLinuxDoSurface,
      isSourceIdentityReady,
      linuxDoCookies,
      reconcileAccountStatusBase,
      releaseAuthSurfaceTickets,
      settleAccountSessionHandoff,
      status.hydrated
    ]
  );
  const reconcileAccountStatus = useCallback(
    (source: SessionSite, options?: ReconcileAccountStatusOptions) =>
      trackAuthReconciliation(
        authSurfaceRegistryRef.current,
        source,
        runAccountReconciliation(source, options),
        showUnresolvedHandoff
      ),
    [runAccountReconciliation, showUnresolvedHandoff]
  );
  const reconcileAuthSurfaceAccountStatus = useCallback(
    (
      source: SessionSite,
      options: {
        surfaceGeneration?: number;
        publishAnonymous?: boolean;
        completeOpenHandoff?: boolean;
        yaohuoIdentityOnly?: boolean;
      } = {}
    ) =>
      reconcileAccountStatus(source, {
        publishAnonymous: false,
        completeOpenHandoff: source === 'linuxdo',
        ...options
      }),
    [reconcileAccountStatus]
  );
  useCommitRefValue(beginAccountIdentityCheckRef, status.beginAccountIdentityCheck);
  useCommitRefValue(reconcileAccountStatusRef, reconcileAccountStatus);
  useCommitRefValue(applyAccountSessionEventRef, status.applyAccountSessionEvent);
  const [handledInterruptedSources] = useState(() => new Set<SessionSite>());
  useEffect(() => {
    if (!status.hydrated || !initialAuthDeepLinkSettled) return;
    for (const source of status.interruptedSources) {
      if (!enabledSessionSources.includes(source)) {
        // Re-enabling a source leaves its handoff pending for explicit confirmation.
        handledInterruptedSources.add(source);
        continue;
      }
      if (!appActive || !isSourceIdentityReady(source) || handledInterruptedSources.has(source)) continue;
      const snapshot = getCachedAccountSnapshot(source);
      if (
        !(snapshot?.handoffPending || snapshot?.logoutPending) ||
        hasOpenAuthSurfaceTicket(authSurfaceRegistryRef.current, source)
      )
        continue;
      handledInterruptedSources.add(source);
      void reconcileAccountStatus(source, { yaohuoIdentityOnly: !!snapshot.logoutPending });
    }
  }, [
    appActive,
    authSurfaceRevision,
    enabledSessionSources,
    handledInterruptedSources,
    initialAuthDeepLinkSettled,
    isSourceIdentityReady,
    reconcileAccountStatus,
    status.hydrated,
    status.interruptedSources
  ]);

  const authSurfaceBlockMessage = (source: SessionSite) => {
    const preparation = getWebViewPreparation(source);
    return preparation && !preparation.ready ? preparation.error || '正在保存登录交接状态…' : '';
  };
  const resetLinuxDoLevelState = useCallback(() => {
    void appQueryClient.cancelQueries({ queryKey: forumQueryKeys.level('linuxdo') });
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.level('linuxdo') });
  }, []);
  const beginNodeImageSurface = useCallback(
    () => beginAuthSurfaceTicket('nodeimage-auth', 'nodeseek', false),
    [beginAuthSurfaceTicket]
  );
  const finishNodeImageSurface = useCallback(
    (reason: AuthSurfaceCloseReason) => finishAuthSurfaceTicket('nodeimage-auth', reason),
    [finishAuthSurfaceTicket]
  );
  const prepareNodeImageSurface = useCallback(() => prepareAuthSurfaceOpenRef.current('nodeimage-auth'), []);
  const readNodeImageRuntime = useCallback(() => readSessionRuntimeSnapshot('nodeseek'), [readSessionRuntimeSnapshot]);
  const reconcileNodeImageAccount = useCallback(
    (surfaceGeneration: number) => reconcileAccountStatus('nodeseek', { surfaceGeneration, publishAnonymous: false }),
    [reconcileAccountStatus]
  );
  const nodeImage = useNodeImageAuthController({
    access: readSessionRuntimeSnapshot('nodeseek', enabledSessionSources.includes('nodeseek')),
    beginSurface: beginNodeImageSurface,
    finishSurface: finishNodeImageSurface,
    notify,
    prepareSurfaceOpen: prepareNodeImageSurface,
    readRuntime: readNodeImageRuntime,
    reconcileAccountStatus: reconcileNodeImageAccount,
    surfaceVisible: showNodeImagePanel,
    webViewBlocked: Boolean(webViewBlockMessage || authSurfaceBlockMessage('nodeseek'))
  });
  const closeYaohuoLoginPanel = useCallback((reason: AuthSurfaceCloseReason = 'close-button') => {
    closeCustomLoginForSurfaceRef.current('yaohuo-login', reason);
  }, []);
  const changeNodeSeekLoginPanel = useCallback(
    (visible: boolean, closeReason: AuthSurfaceCloseReason = 'close-button') => {
      if (visible && (!canOpenAuthSurface('nodeseek') || !enabledSessionSources.includes('nodeseek'))) return;
      if (visible && customLoginActiveSiteRef.current === 'nodeseek') {
        closeCustomLoginForSurfaceRef.current('nodeseek-login', 'switch-surface');
      }
      const wasVisible = authSurfaceVisible('nodeseek-login');
      if (visible === wasVisible) return;
      if (visible && !prepareAuthSurfaceOpenRef.current('nodeseek-login')) return;
      nodeSeekLoginPanelRequestRef.current += 1;
      if (visible) {
        beginAuthSurfaceTicket('nodeseek-login', 'nodeseek');
      } else {
        cancelLoginPanelCheck();
        clearNodeSeekRecovery(closeReason !== 'success');
        handleClearCredentialLoginIntent('nodeseek');
      }
      webViewRef.current?.stopLoading();
      setLoadingLoginPage(visible);
      if (!visible) finishAuthSurfaceTicket('nodeseek-login', closeReason);
    },
    [
      authSurfaceVisible,
      beginAuthSurfaceTicket,
      canOpenAuthSurface,
      cancelLoginPanelCheck,
      clearNodeSeekRecovery,
      enabledSessionSources,
      finishAuthSurfaceTicket,
      handleClearCredentialLoginIntent
    ]
  );
  const isLinuxDoPanelVisible = useCallback(
    () => authSurfaceVisible('linuxdo-login') && customLoginActiveSiteRef.current !== 'linuxdo',
    [authSurfaceVisible]
  );
  const getLinuxDoSurfaceGeneration = useCallback(() => {
    const ticket = authSurfaceRegistryRef.current.active['linuxdo-login'];
    return ticket?.phase === 'open' ? ticket.generation : undefined;
  }, []);
  const handleLinuxDoSurfaceOpened = useCallback(
    ({ accountBarrier }: { accountBarrier: boolean }) => {
      if (accountBarrier) {
        beginAuthSurfaceTicket('linuxdo-login', 'linuxdo');
        return;
      }
      if (!isAuthSurfaceVisible(authSurfaceRegistryRef.current, 'linuxdo-login')) {
        authSurfaceRegistryRef.current.generation++;
        linuxDoCookies.invalidateBarrier();
      }
      showAuthSurface(authSurfaceRegistryRef.current, 'linuxdo-login');
      bumpAuthSurfaces();
    },
    [beginAuthSurfaceTicket, bumpAuthSurfaces, linuxDoCookies]
  );
  const prepareLinuxDoCookieResponseBarrier = useCallback(() => {
    cancelLinuxDoBrowserHandoff();
    const surfaceGeneration = authSurfaceRegistryRef.current.generation;
    return linuxDoCookies.prepare({
      owner: authSurfaceLifetimeRef.current.signal,
      marker: getWebViewPreparation('linuxdo')?.promise,
      ownerIsCurrent: (owner) => authSurfaceLifetimeRef.current.signal === owner,
      apply: () => setLinuxDoCookieResponseBarrier(true, 'surface-open', surfaceGeneration)
    });
  }, [cancelLinuxDoBrowserHandoff, getWebViewPreparation, linuxDoCookies]);
  const prepareLinuxDoVerificationBrowser = useCallback(() => {
    const barrier = prepareLinuxDoCookieResponseBarrier();
    // A dedicated reading challenge owns a WebView session without opening a login ticket.
    const session = linuxDoWebViewSessionRef.current;
    const generation = linuxDoCookies.barrierGeneration;
    return prepareAnonymousBrowser(
      readSessionRuntimeSnapshot('linuxdo'),
      barrier,
      () =>
        linuxDoWebViewSessionRef.current === session &&
        linuxDoCookies.barrierGeneration === generation &&
        isLinuxDoPanelVisible() &&
        !readSessionRuntimeSnapshot('linuxdo').authSurfaceOpen
    );
  }, [
    isLinuxDoPanelVisible,
    linuxDoCookies,
    prepareAnonymousBrowser,
    prepareLinuxDoCookieResponseBarrier,
    readSessionRuntimeSnapshot
  ]);
  const linuxDoWebViewMounts = useRef<{ account: boolean; customAccount: boolean; packet: number | null }>({
    account: false,
    customAccount: false,
    packet: null
  });
  const syncLinuxDoWebViewMount = useCallback(() => {
    const mounts = linuxDoWebViewMounts.current;
    linuxDoCookies.observeMount(mounts.account || mounts.customAccount || mounts.packet !== null);
  }, [linuxDoCookies]);
  const handleCustomLoginLinuxDoMountChange = useCallback(
    (mounted: boolean) => {
      linuxDoWebViewMounts.current.customAccount = mounted;
      syncLinuxDoWebViewMount();
    },
    [syncLinuxDoWebViewMount]
  );
  const packetAuthorizationRef = useRef<LinuxDoPacketAuthorization | null>(null);
  const beginLinuxDoPacketAuthorization = useCallback(() => {
    const account = readSessionRuntimeSnapshot('linuxdo');
    if (!isConfirmedWritableSnapshot(account)) return null;
    if (!prepareAuthSurfaceOpenRef.current('linuxdo-packet')) return null;
    const ticket = beginAuthSurfaceTicket('linuxdo-packet', 'linuxdo', false, false);
    const lifetime = new AbortController();
    let reconciliation: Promise<boolean> | undefined;
    const authorization: LinuxDoPacketAuthorization = {
      ready: prepareLinuxDoCookieResponseBarrier(),
      isActive: () => !lifetime.signal.aborted,
      onRevoked(listener) {
        if (lifetime.signal.aborted) listener();
        else lifetime.signal.addEventListener('abort', listener, { once: true });
        return () => lifetime.signal.removeEventListener('abort', listener);
      },
      observeMount(mounted) {
        const mounts = linuxDoWebViewMounts.current;
        if (mounted && !lifetime.signal.aborted) mounts.packet = ticket.generation;
        else if (!mounted && mounts.packet === ticket.generation) mounts.packet = null;
        syncLinuxDoWebViewMount();
      },
      close(reason, handoff) {
        if (reconciliation) return reconciliation;
        if (packetAuthorizationRef.current !== authorization) return Promise.resolve(false);
        packetAuthorizationRef.current = null;
        const result = finishAuthSurfaceTicket('linuxdo-packet', reason, handoff);
        reconciliation = Promise.resolve(result).then((outcome) => {
          const latest = readSessionRuntimeSnapshot('linuxdo');
          return (
            outcome?.status === 'same' &&
            !outcome.partial &&
            isConfirmedWritableSnapshot(latest) &&
            isSameSessionScope(latest, ticket)
          );
        });
        lifetime.abort();
        return reconciliation;
      }
    };
    packetAuthorizationRef.current = authorization;
    return authorization;
  }, [
    beginAuthSurfaceTicket,
    finishAuthSurfaceTicket,
    prepareLinuxDoCookieResponseBarrier,
    readSessionRuntimeSnapshot,
    syncLinuxDoWebViewMount
  ]);
  const beginLinuxDoCreditSurface = useCallback(
    (mode: 'manual' | 'silent') => beginAuthSurfaceTicket('linuxdo-credit', 'linuxdo', false, mode === 'manual'),
    [beginAuthSurfaceTicket]
  );
  const canStartLinuxDoCreditSilent = useCallback(
    () => canOpenAuthSurface('linuxdo') && authSurfaceRegistryRef.current.visible === null,
    [canOpenAuthSurface]
  );
  const prepareLinuxDoCreditSurface = useCallback(() => prepareAuthSurfaceOpenRef.current('linuxdo-credit'), []);
  const readLinuxDoCreditRuntime = useCallback(
    () => readSessionRuntimeSnapshot('linuxdo'),
    [readSessionRuntimeSnapshot]
  );
  const finishLoginSurfaceTicket = useCallback(
    (
      surface: AuthSurface,
      reason: AuthSurfaceCloseReason,
      options?: AuthSurfaceHandoff & {
        parentTraceId?: string;
        untouchedLogin?: boolean;
        recheckPrevious?: true;
        fromVerificationPage?: boolean;
      }
    ) => {
      if (surface !== 'linuxdo-login') return finishAuthSurfaceTicket(surface, reason, options);
      const initializationIncomplete = reason === 'initialization-incomplete';
      const registry = authSurfaceRegistryRef.current;
      const login = registry.active['linuxdo-login'];
      const companions =
        initializationIncomplete || options?.fromVerificationPage ? takeLinuxDoCompanionHandoffs(registry) : [];
      if (initializationIncomplete && (login?.phase === 'open' || companions.length)) {
        beginAccountIdentityCheckRef.current('linuxdo', ++registry.generation);
        applyAccountSessionEventRef.current({
          site: 'linuxdo',
          type: 'check-failed',
          message: '网站登录初始化尚未完成，请重新打开登录页后检测登录。'
        });
      }
      const reconciliation = finishAuthSurfaceTicket(surface, reason, options);
      let companionWork: Promise<void> | undefined;
      if (initializationIncomplete && companions.length) {
        companionWork = handoffLinuxDoCookies(options?.parentTraceId).then(() => releaseAuthSurfaceTickets(companions));
      } else if (!reconciliation && companions.length && enabledSourcesRef.current.includes('linuxdo')) {
        // Dedicated reading verification has no account ticket. Settle the companion surfaces it replaced.
        companionWork = linuxDoCookies.reconcileCompanions(async () => {
          if (
            !companions.every(
              (ticket) =>
                registry.active[ticket.surface]?.generation === ticket.generation &&
                registry.active[ticket.surface]?.phase !== 'open'
            ) ||
            hasOpenAuthDocument(registry, 'linuxdo')
          )
            throw new CancelledError();
          const result = await reconcileAccountStatusRef.current('linuxdo', {
            surfaceGeneration: Math.max(...companions.map((ticket) => ticket.generation)),
            onlyTickets: companions
          });
          if (result.status === 'unknown') throw new Error(result.error);
          if (result.status === 'stale') throw new CancelledError();
        });
      }
      if (companionWork) {
        // The reading controller observes the original failure through linuxDoCookies.settled().
        void trackAuthReconciliation(registry, 'linuxdo', companionWork, showUnresolvedHandoff).catch(() => undefined);
      } else if (!reconciliation && promoteUnresolvedReconciliations(registry, 'linuxdo')) {
        showUnresolvedHandoff();
      }
      if (reason === 'authoritative-recovery')
        void linuxDoCookies.settled().then(
          () => reading.verified(),
          () => undefined
        );
      return reconciliation;
    },
    [
      enabledSourcesRef,
      finishAuthSurfaceTicket,
      handoffLinuxDoCookies,
      linuxDoCookies,
      reading,
      releaseAuthSurfaceTickets,
      showUnresolvedHandoff
    ]
  );
  const getRecoveryRoute = recoveryNavigation?.getRoute;
  const hasRecoveryRoute = recoveryNavigation?.hasRoute;
  const isRecoveryRouteFocused = useCallback((key: string) => getRecoveryRoute?.()?.key === key, [getRecoveryRoute]);
  // Route callbacks may arrive together, before React has painted the first verification.
  const activeVerification = useLatestCallback(() => {
    if (customLoginActiveSiteRef.current) return null;
    if (authSurfaceVisible('nodeseek-login')) return 'nodeseek';
    if (recoveryPanel.routeKey && !isRecoveryRouteFocused(recoveryPanel.routeKey)) return null;
    return isLinuxDoPanelVisible() || recoveryPanel.phase !== 'idle' ? 'linuxdo' : null;
  });
  const verification = useVerificationController({
    fetcher,
    getLinuxDoSurfaceGeneration,
    onRecoveryStateChanged: setRecoveryPanel,
    getRecoveryScope: getLinuxDoRecoveryScope,
    awaitLinuxDoWebViewUnmount: linuxDoCookies.awaitUnmount,
    awaitLinuxDoCookieHandoff: linuxDoCookies.settled,
    handoffLinuxDoCookies,
    canRecheckPreviousAccount: () => {
      const ticket = authSurfaceRegistryRef.current.active['linuxdo-login'];
      const current = readSessionRuntimeSnapshot('linuxdo');
      return (
        ticket?.phase === 'open' &&
        current.authenticated &&
        current.sourceEnabled === true &&
        isSameSessionScope(current, ticket)
      );
    },
    canOpenLinuxDoPanel: () =>
      !customLoginActiveSiteRef.current &&
      activeVerification() !== 'nodeseek' &&
      canOpenAuthSurface('linuxdo') &&
      verificationAppActiveRef.current &&
      enabledSourcesRef.current.includes('linuxdo'),
    changeNodeSeekLoginPanel,
    checkingRequestIdRef,
    closeYaohuoLoginPanel,
    commitLinuxDoWebViewUserAgent,
    linuxDoWebViewMountTimerRef,
    linuxDoWebViewRef,
    linuxDoWebViewSessionRef,
    isLinuxDoSurfaceVisible: isLinuxDoPanelVisible,
    isRecoveryRouteFocused,
    notify,
    onQueuedLinuxDoLoginCanceled: () => handleClearCredentialLoginIntent('linuxdo'),
    onBeforeLinuxDoSurfaceOpened: () => {
      if (customLoginActiveSiteRef.current === 'linuxdo') {
        closeCustomLoginForSurfaceRef.current('linuxdo-login', 'switch-surface');
      }
      prepareAuthSurfaceOpenRef.current('linuxdo-login');
    },
    onLoginWebViewFailure: handleCredentialLoginWebViewFailure,
    onLinuxDoSurfaceClosed: ({ reason, parentTraceId, handoff, recheckPrevious }) => {
      if (!handoff) handleClearCredentialLoginIntent('linuxdo');
      if (!handoff?.keepTicket)
        finishLoginSurfaceTicket('linuxdo-login', reason, {
          parentTraceId,
          fromVerificationPage: true,
          recheckPrevious
        });
    },
    onLinuxDoSurfaceOpened: handleLinuxDoSurfaceOpened,
    prepareLinuxDoCookieResponseBarrier: prepareLinuxDoVerificationBrowser,
    reconcileAccountStatus: (source, options) =>
      reconcileAuthSurfaceAccountStatus(source, {
        ...options,
        surfaceGeneration: getLinuxDoSurfaceGeneration()
      }),
    setChecking,
    setLinuxDoWebViewError,
    setLinuxDoWebViewKey,
    setLoadingLinuxDoPage,
    setMountLinuxDoWebView,
    updateLinuxDoSession: session.updateLinuxDoSession,
    updateNodeSeekSession: session.updateNodeSeekSession
  });
  const changeLinuxDoPanelRef = useCommittedRef(verification.changeLinuxDoPanel);
  const screenRef = useCommittedRef(screen);
  const finishLinuxDoCreditSurface = useCallback(
    (reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => {
      const registry = authSurfaceRegistryRef.current;
      const owner = authSurfaceLifetimeRef.current.signal;
      const routeKey = getRecoveryRoute?.()?.key;
      const manualSuccess = reason === 'success' && isAuthSurfaceVisible(registry, 'linuxdo-credit');
      return (
        finishAuthSurfaceTicket('linuxdo-credit', reason, {
          ...handoff,
          onVerificationRequired: (ticket) => {
            const current = readLinuxDoCreditRuntime();
            if (
              !manualSuccess ||
              owner.aborted ||
              screenRef.current !== 'more' ||
              routeKey !== getRecoveryRoute?.()?.key ||
              registry.visible !== null ||
              registry.generation !== ticket.generation ||
              registry.active['linuxdo-credit']?.generation !== ticket.generation ||
              registry.active['linuxdo-credit'].phase === 'open' ||
              !isSameSessionScope(current, ticket) ||
              !changeLinuxDoPanelRef.current(true, true)
            )
              return false;
            // The account barrier keeps these queries paused until the verified identity is saved.
            invalidateLinuxDoCreditQueries('none');
            return true;
          }
        }) ?? handoffLinuxDoCookies().then(() => ({ status: 'stale' }) as const)
      );
    },
    [
      changeLinuxDoPanelRef,
      finishAuthSurfaceTicket,
      getRecoveryRoute,
      handoffLinuxDoCookies,
      readLinuxDoCreditRuntime,
      screenRef
    ]
  );
  const linuxDoCredit = useLinuxDoCreditAuthController({
    appActive,
    beginSurface: beginLinuxDoCreditSurface,
    canStartSilent: canStartLinuxDoCreditSilent,
    finishSurface: finishLinuxDoCreditSurface,
    forumLoginGeneration: getLinuxDoSurfaceGeneration(),
    getUserAgent: getLinuxDoUserAgent,
    notify,
    prepareCookieBarrier: prepareLinuxDoCookieResponseBarrier,
    prepareSurfaceOpen: prepareLinuxDoCreditSurface,
    readRuntime: readLinuxDoCreditRuntime,
    screenActive: screen === 'more',
    surfaceVisible: showLinuxDoCreditPanel
  });
  const {
    access: store,
    panel: storePanel,
    close: closeStorePanel
  } = useStoreAccess({
    appActive,
    fetcher,
    gateway: readGateway,
    currentUser: () => readAccountSessionSnapshot('linuxdo').currentUser,
    runtime: readLinuxDoCreditRuntime,
    pendingHandoff: () => pendingAuthHandoff(authSurfaceRegistryRef.current, 'linuxdo'),
    beginSurface: () => {
      if (authSurfaceRegistryRef.current.visible || !prepareAuthSurfaceOpenRef.current('linuxdo-store')) return null;
      return beginAuthSurfaceTicket('linuxdo-store', 'linuxdo', false);
    },
    finishSurface: (reason, handoff) => finishAuthSurfaceTicket('linuxdo-store', reason, handoff),
    getUserAgent: getLinuxDoUserAgent,
    prepareCookieBarrier: prepareLinuxDoCookieResponseBarrier,
    ensureProxyReady: ensureNetworkProxyReadyForAuth,
    proxyBlocked: () => Boolean(webViewBlockMessage || readLiveNetworkProxyStatus().blockMessage)
  });

  const openLinuxDoVerification = verification.showLinuxDoVerification;
  const showLinuxDoVerification = useCallback(
    (message?: string, request?: LinuxDoVerificationRequest) => {
      const route = request ? getRecoveryRoute?.() : undefined;
      const publishedKey = getPublishedRecoveryRoute?.()?.key;
      // During a navigation commit the previous page may still own its read callback.
      if (route && publishedKey && publishedKey !== route.key) return Promise.resolve(false);
      return openLinuxDoVerification(message, request, route && !isAccountCenterFocused?.() ? route.key : undefined);
    },
    [getPublishedRecoveryRoute, getRecoveryRoute, isAccountCenterFocused, openLinuxDoVerification]
  );

  const deferredReadingRecovery = useRef<LinuxDoReadingRecovery | null>(null);
  const showReadingVerification = useCallback(
    (recovery: LinuxDoReadingRecovery) => {
      if (!recovery.isCurrent()) return;
      if (recovery.isExpired?.()) {
        recovery.cancel();
        return;
      }
      const route = getRecoveryRoute?.();
      if (
        customLoginActiveSiteRef.current ||
        activeVerification() === 'nodeseek' ||
        !canOpenAuthSurface('linuxdo') ||
        (getRecoveryRoute && !route?.reading)
      ) {
        deferredReadingRecovery.current = recovery;
        return;
      }
      deferredReadingRecovery.current = null;
      void openLinuxDoVerification('阅读记录同步需要完成 Cloudflare 验证', recovery, route?.key);
    },
    [activeVerification, canOpenAuthSurface, getRecoveryRoute, openLinuxDoVerification]
  );
  useCommitRefValue(readingVerificationRef, showReadingVerification);
  useEffect(() => {
    const pending = deferredReadingRecovery.current;
    if (pending && !linuxDoLogout && appActive && (!getRecoveryRoute || recoveryRoute?.reading)) {
      deferredReadingRecovery.current = null;
      showReadingVerification(pending);
    }
  }, [appActive, authSurfaceRevision, getRecoveryRoute, recoveryRoute, showReadingVerification, linuxDoLogout]);

  const tryLinuxDoPostChallengeCheck = verification.tryLinuxDoPostChallengeCheck;
  useEffect(() => {
    if (inlineRecovery?.presented) tryLinuxDoPostChallengeCheck();
  }, [inlineRecovery?.presented, recoveryPanel.routeKey, tryLinuxDoPostChallengeCheck]);
  const closeLinuxDoPanel = verification.closeLinuxDoPanel;
  useEffect(() => {
    const origin = recoveryPanel.routeKey;
    if (origin && recoveryRoute?.key !== origin && hasRecoveryRoute?.(origin) === false)
      closeLinuxDoPanel(true, 'navigation-away');
  }, [closeLinuxDoPanel, hasRecoveryRoute, recoveryPanel.routeKey, recoveryRoute]);
  const recoveryScope = getLinuxDoRecoveryScope();
  const previousRecoveryScopeRef = useRef(recoveryScope);
  useEffect(() => {
    if (previousRecoveryScopeRef.current !== recoveryScope && recoveryPanel.phase !== 'idle')
      closeLinuxDoPanel(true, 'navigation-away');
    previousRecoveryScopeRef.current = recoveryScope;
  }, [closeLinuxDoPanel, recoveryScope, recoveryPanel.phase]);
  const showNodeSeekVerification = verification.showNodeSeekVerification;
  const cancelLinuxDoCheckForInactiveApp = verification.cancelLinuxDoCheckForInactiveApp;
  const linuxDoSourceEnabled = enabledSessionSources.includes('linuxdo');
  const previousLinuxDoSource = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const owner = authSurfaceLifetimeRef.current.signal;
    const observation = new AbortController();
    if (!linuxDoSourceEnabled) cancelLinuxDoBrowserHandoff();
    linuxDoCookies.cancelHandoff();
    const previous = previousLinuxDoSource.current;
    const reason = previous !== undefined && previous !== linuxDoSourceEnabled ? 'source-change' : 'startup';
    if (contentSourcesReady || previous !== undefined) previousLinuxDoSource.current = linuxDoSourceEnabled;
    const barrier = setLinuxDoBarrier(!linuxDoSourceEnabled || hasOpenLinuxDoSurface(), reason);
    const generation = linuxDoCookies.barrierGeneration;
    void barrier.catch((error) => {
      if (
        isCancelledError(error) ||
        observation.signal.aborted ||
        owner.aborted ||
        authSurfaceLifetimeRef.current.signal !== owner ||
        linuxDoCookies.barrierGeneration !== generation
      )
        return;
      notifyRef.current('登录会话交接未完成，请刷新账号页面重试。');
    });
    return () => observation.abort();
  }, [
    linuxDoSourceEnabled,
    contentSourcesReady,
    cancelLinuxDoBrowserHandoff,
    hasOpenLinuxDoSurface,
    linuxDoCookies,
    notifyRef,
    setLinuxDoBarrier
  ]);
  useEffect(() => {
    if (appActive) return;
    cancelLoginPanelCheck();
    cancelLinuxDoCheckForInactiveApp();
  }, [appActive, cancelLoginPanelCheck, cancelLinuxDoCheckForInactiveApp]);
  const closeNodeImageAuthPanel = nodeImage.panel.close;
  const closeLinuxDoCreditPanel = linuxDoCredit.panel.close;
  const {
    page: verificationPage,
    open: openVerificationPage,
    showConnectVerification,
    showReadVerification,
    cancel: cancelVerificationPage
  } = useAccountVerification(
    (source) => {
      const registry = authSurfaceRegistryRef.current;
      if (
        !verificationAppActiveRef.current ||
        !enabledSourcesRef.current.includes(source) ||
        !canOpenAuthSurface(source) ||
        status.isProbeRunning(source) ||
        !canBeginSiteVerification(registry, source)
      )
        return null;
      const account = readSessionRuntimeSnapshot(source);
      const { identityKey, sessionEpoch } = account;
      const preparation = authSurfacePreparationsRef.current[source];
      // A read-only challenge reserves the document without persisting a login handoff.
      const ticket = beginAuthSurface(
        registry,
        { source, surface: 'site-verification', identityKey, sessionEpoch },
        false
      );
      const barrier = source === 'linuxdo' ? prepareLinuxDoCookieResponseBarrier() : Promise.resolve();
      const generation = linuxDoCookies.barrierGeneration;
      let closing: Promise<void> | undefined;
      const ready = prepareAnonymousBrowser(account, barrier, () => !closing && isTicketOpen(ticket));
      const close = () =>
        (closing ??= (async () => {
          try {
            await barrier.catch(() => undefined);
            const active = registry.active[ticket.surface];
            if (
              source === 'linuxdo' &&
              active?.generation === ticket.generation &&
              linuxDoCookies.barrierGeneration === generation &&
              !siteLogoutRef.current.linuxdo &&
              !hasOpenAuthDocument(registry, source, active)
            )
              await handoffLinuxDoCookies();
          } finally {
            if (registry.active[ticket.surface]?.generation === ticket.generation) {
              finishAuthSurface(registry, ticket.surface, 'authoritative-recovery');
              if (!authSurfaceLifetimeRef.current.signal.aborted) bumpAuthSurfaces();
            }
          }
        })());
      const isCurrent = () => {
        const active = readSessionRuntimeSnapshot(source);
        return (
          active.sourceEnabled === true &&
          isSameSessionScope(active, account) &&
          authSurfacePreparationsRef.current[source] === preparation &&
          (source !== 'linuxdo' || linuxDoCookies.barrierGeneration === generation)
        );
      };
      return { ready, close, isCurrent };
    },
    () =>
      !!(
        webViewBlockMessage ||
        readLiveNetworkProxyStatus().blockMessage ||
        authSurfaceRegistryRef.current.visible ||
        recoveryPanel.phase !== 'idle'
      ),
    notify
  );
  const closeAuthSurface = useCallback(
    (surface: AuthSurface, reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => {
      if (surface === 'site-verification') {
        cancelVerificationPage();
        return;
      }
      if (closeCustomLoginForSurfaceRef.current(surface, reason)) return;
      if (surface === 'linuxdo-login') closeLinuxDoPanel(true, reason);
      else if (surface === 'linuxdo-credit') closeLinuxDoCreditPanel(reason, handoff);
      else if (surface === 'linuxdo-store') closeStorePanel(reason, handoff);
      else if (surface === 'linuxdo-packet') void packetAuthorizationRef.current?.close(reason, handoff);
      else if (surface === 'nodeimage-auth') closeNodeImageAuthPanel(reason);
      else if (surface === 'nodeseek-login') changeNodeSeekLoginPanel(false, reason);
    },
    [
      cancelVerificationPage,
      changeNodeSeekLoginPanel,
      closeLinuxDoPanel,
      closeLinuxDoCreditPanel,
      closeStorePanel,
      closeNodeImageAuthPanel
    ]
  );
  const prepareAuthSurfaceOpen = useCallback(
    (openingSurface: AuthSurface) => {
      if (!canOpenAuthSurface(authSurfaceSource(openingSurface))) return false;
      const handoff =
        openingSurface === 'linuxdo-login'
          ? { handoffOwner: prepareLinuxDoSurfaceOpen(authSurfaceRegistryRef.current) }
          : undefined;
      closeOtherAuthSurfaces(openingSurface, closeAuthSurface, handoff);
      return true;
    },
    [canOpenAuthSurface, closeAuthSurface]
  );
  useCommitRefValue(prepareAuthSurfaceOpenRef, prepareAuthSurfaceOpen);
  useEffect(() => {
    if (!enabledSessionSources.includes('nodeseek')) {
      closeCustomLoginForSurfaceRef.current('nodeseek-login', 'source-disabled');
      changeNodeSeekLoginPanel(false, 'source-disabled');
      closeNodeImageAuthPanel('source-disabled');
    }
    if (!enabledSessionSources.includes('yaohuo')) closeYaohuoLoginPanel('source-disabled');
    if (!enabledSessionSources.includes('linuxdo')) {
      discardLinuxDoHandoffs(authSurfaceRegistryRef.current);
      closeCustomLoginForSurfaceRef.current('linuxdo-login', 'source-disabled');
      closeLinuxDoPanel(true, 'source-disabled');
      closeLinuxDoCreditPanel('source-disabled');
      closeStorePanel('source-disabled');
      void packetAuthorizationRef.current?.close('source-disabled');
      if (promoteUnresolvedReconciliations(authSurfaceRegistryRef.current, 'linuxdo')) showUnresolvedHandoff();
    }
  }, [
    changeNodeSeekLoginPanel,
    closeLinuxDoPanel,
    closeLinuxDoCreditPanel,
    closeNodeImageAuthPanel,
    closeStorePanel,
    closeYaohuoLoginPanel,
    enabledSessionSources,
    showUnresolvedHandoff
  ]);
  const clearLoginState = async (source: SessionSite, isAttemptCurrent = () => true) => {
    const surface = `${source}-login` as const;
    const preparation = authSurfacePreparationsRef.current[source];
    if (!isAttemptCurrent() || !preparation || !authSurfaceVisible(surface)) return false;
    const ownsClear = status.beginAccountSessionClear(source);
    const isCurrent = () =>
      isAttemptCurrent() &&
      ownsClear() &&
      authSurfacePreparationsRef.current[source] === preparation &&
      authSurfaceVisible(surface);
    try {
      await preparation.promise;
    } catch {
      if (!isCurrent()) return false;
      throw new Error(preparation.error || '登录会话保存失败，请关闭后重试');
    }
    if (!isCurrent()) return false;
    if (source === 'linuxdo') {
      cancelLinuxDoBrowserHandoff();
      linuxDoCookies.invalidateBarrier();
      const documentKey = verification.retireLinuxDoWebViewForClear();
      try {
        await Promise.all([linuxDoCookies.awaitUnmount(), setLinuxDoCookieResponseBarrier(true, 'explicit-clear')]);
        return await clearManagedLoginState(source, isCurrent);
      } catch (error) {
        if (!isCurrent()) return false;
        verification.setLinuxDoWebViewErrorForSession('登录清理未完成，请重新打开登录页后重试。', documentKey);
        throw error;
      }
    }
    return clearManagedLoginState(source, isCurrent);
  };
  const verificationSource = authSurfaceRegistryRef.current.active['site-verification']?.source;
  const mountedLinuxDoVerification = !!verificationPage && verificationSource === 'linuxdo';
  const mountedLinuxDoCreditWebView = Boolean(linuxDoCredit.panel.document) && !webViewBlockMessage;
  const mountedStoreWebView = Boolean(storePanel) && !webViewBlockMessage;
  useLayoutEffect(() => {
    linuxDoWebViewMounts.current.account =
      mountLinuxDoWebView || mountedLinuxDoCreditWebView || mountedLinuxDoVerification || mountedStoreWebView;
    syncLinuxDoWebViewMount();
  }, [
    mountLinuxDoWebView,
    mountedLinuxDoCreditWebView,
    mountedLinuxDoVerification,
    mountedStoreWebView,
    syncLinuxDoWebViewMount
  ]);
  const account = useAccountController({
    checkingRequestIdRef,
    clearLoginState,
    commitNodeSeekWebViewUserAgent,
    isAccountCenterFocused,
    sessionEpochs: session.forumSessionEpochs,
    nodeSeekLoginPanelRequestRef,
    notify,
    onLoginWebViewFailure: handleCredentialLoginWebViewFailure,
    linuxDoLevelPlan: resolveForumReadPlan(
      'linuxdo',
      'level',
      linuxDoSourceEnabled,
      readSessionRuntimeSnapshot('linuxdo', linuxDoSourceEnabled)
    ),
    resetLinuxDoLevelState,
    resetLinuxDoWebView: verification.resetLinuxDoWebView,
    reconcileAccountStatus: reconcileAuthSurfaceAccountStatus,
    setChecking,
    screen,
    showLinuxDoVerification: verification.showLinuxDoVerification,
    showConnectVerification,
    readGateway,
    showLoginPanel,
    webViewRef
  });
  const openCustomLoginBridge = useCallback(
    (site: SessionSite, fill = false, message?: string) =>
      openCustomLoginRef.current(site, fill, { notice: message ? { tone: 'info', message } : null }),
    []
  );
  const canPrepareCredentialFill = (site: CredentialSite) =>
    enabledSourcesRef.current.includes(site) && !getWebViewPreparation(site)?.error;
  const credentials = useAccountCredentialController({
    changeLinuxDoPanel: verification.changeLinuxDoPanel,
    changeNodeSeekLoginPanel,
    canPrepareCredentialFill,
    notify,
    openCustomLogin: openCustomLoginBridge,
    refreshAccountStatus: (onSiteChecked) =>
      status.refreshAccountStatus({
        onSiteChecked,
        reconcile: (site) => reconcileAccountStatus(site, { foreground: true })
      }),
    webViewBlockMessage
  });
  const handleCustomLoginActiveSiteChange = useCallback((activeSite: SessionSite | null) => {
    customLoginActiveSiteRef.current = activeSite;
  }, []);
  const prepareCustomLoginSurfaceOpen = useCallback(
    (surface: AuthSurface) => {
      prepareAuthSurfaceOpen(surface);
      if (surface === 'linuxdo-login') {
        const handOverOpenTicket =
          isLinuxDoPanelVisible() && authSurfaceRegistryRef.current.active['linuxdo-login']?.phase === 'open';
        closeLinuxDoPanel(true, 'switch-surface', { keepTicket: handOverOpenTicket });
      } else if (surface === 'nodeseek-login') {
        if (authSurfaceVisible('nodeseek-login') && customLoginActiveSiteRef.current !== 'nodeseek') {
          changeNodeSeekLoginPanel(false, 'switch-surface');
        }
      }
    },
    [authSurfaceVisible, changeNodeSeekLoginPanel, closeLinuxDoPanel, isLinuxDoPanelVisible, prepareAuthSurfaceOpen]
  );
  const customLogin = useCustomLoginController({
    appActive,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    canOpenAuthSurface,
    canPrepareCredentialFill,
    clearCredentialLoginIntent: credentials.clearCredentialLoginIntent,
    clearLoginState,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    credentialSummaries: credentials.credentialSummaries,
    enabledSourcesRef,
    ensureNetworkProxyReady: ensureNetworkProxyReadyForAuth,
    fetcher,
    fillNativeForm: credentials.fillNativeForm,
    finishAuthSurfaceTicket: finishLoginSurfaceTicket,
    getWebViewPreparation,
    handoffLinuxDoCookies,
    isNativeFillPending: credentials.isNativeFillPending,
    loginNavigation,
    nativeFillPendingSite: credentials.nativeFillPendingSite,
    notify,
    onActiveSiteChange: handleCustomLoginActiveSiteChange,
    onLinuxDoWebViewMountChange: handleCustomLoginLinuxDoMountChange,
    openBrowserUrl,
    prepareAuthSurfaceOpen: prepareCustomLoginSurfaceOpen,
    prepareLinuxDoCookieResponseBarrier,
    proxyEnabled: proxyEnabled ?? readLiveNetworkProxyStatus().mode !== 'system',
    readAccountSessionSnapshot,
    readCurrentNetworkProxyStatus: readLiveNetworkProxyStatus,
    reconcileAccountStatus: (site, acceptLogin) =>
      reconcileAccountStatus(site, {
        completeOpenHandoff: acceptLogin,
        publishAnonymous: false,
        yaohuoIdentityOnly: site === 'yaohuo',
        foreground: true
      }),
    webViewBlockMessage
  });
  const { closeCustomLogin, handleDiscourseAuthRedirect, openCustomLogin: openCustomLoginSurface } = customLogin;
  useCommitRefValue(openCustomLoginRef, openCustomLoginSurface);
  useCommitRefValue(closeCustomLoginForSurfaceRef, (surface, reason) => {
    const activeSite = customLoginActiveSiteRef.current;
    if (!activeSite || `${activeSite}-login` !== surface) return false;
    closeCustomLogin(reason);
    return true;
  });
  const handledAuthRedirectIdRef = useRef(0);
  useLayoutEffect(() => {
    if (
      linuxDoLogout ||
      !contentSourcesReady ||
      !discourseAuthRedirect ||
      discourseAuthRedirect.id <= handledAuthRedirectIdRef.current
    )
      return;
    handledAuthRedirectIdRef.current = discourseAuthRedirect.id;
    void handleDiscourseAuthRedirect(discourseAuthRedirect).then(() => {
      if (
        handledAuthRedirectIdRef.current === discourseAuthRedirect.id &&
        (!initialAuthDeepLinkSettled || discourseAuthRedirect.origin === 'cold')
      )
        onInitialAuthDeepLinkSettledRef.current?.();
    });
  }, [
    contentSourcesReady,
    discourseAuthRedirect,
    handleDiscourseAuthRedirect,
    initialAuthDeepLinkSettled,
    onInitialAuthDeepLinkSettledRef,
    linuxDoLogout
  ]);
  const finishSiteLogout = useCallback(
    async ({ request, resolve }: SiteLogoutScope) => {
      if (siteLogoutRef.current[request.site]?.request !== request || authSurfaceLifetimeRef.current.signal.aborted)
        return;
      try {
        if (
          request.site === 'linuxdo' &&
          enabledSourcesRef.current.includes('linuxdo') &&
          !hasAuthSurfaceBarrierForSource(authSurfaceRegistryRef.current, 'linuxdo')
        ) {
          await handoffLinuxDoCookies();
        }
      } catch {
        notify('暂时无法恢复 linux.do 的会话读取，请稍后刷新。');
      } finally {
        if (siteLogoutRef.current[request.site]?.request === request) {
          const next = { ...siteLogoutRef.current };
          delete next[request.site];
          siteLogoutRef.current = next;
          setSiteLogouts(next);
        }
        resolve();
      }
    },
    [enabledSourcesRef, handoffLinuxDoCookies, notify]
  );
  const { beginAccountSessionClear, setLogoutPending } = status;
  const offerAccountVerification = useCallback(
    (site: SessionSite, purpose: 'account' | 'logout', originIsCurrent = isAccountCenterFocused) => {
      const scope = readSessionRuntimeSnapshot(site);
      const preparation = authSurfacePreparationsRef.current[site];
      const owner = authSurfaceLifetimeRef.current.signal;
      const isCurrent = () => {
        const active = readSessionRuntimeSnapshot(site);
        return (
          !owner.aborted &&
          originIsCurrent?.() !== false &&
          active.sourceEnabled === true &&
          isSameSessionScope(active, scope) &&
          authSurfacePreparationsRef.current[site] === preparation &&
          !siteLogoutRef.current[site] &&
          authSurfaceRegistryRef.current.visible === null
        );
      };
      return openVerificationPage({
        purpose,
        target: site,
        actionLabel: '验证后核对账号',
        subtitle: purpose === 'logout' ? '验证后只核对账号，退出需再次确认。' : '验证后核对当前账号',
        isCurrent,
        resume: async () => {
          if (!isCurrent() || !verificationAppActiveRef.current) return;
          const result = await reconcileAccountStatus(site, { foreground: true, yaohuoIdentityOnly: true });
          if (result.status === 'stale') return;
          if (result.status === 'unknown') {
            notify(
              result.errorInfo.kind === 'verification-required'
                ? '网站仍需验证，请稍后重新核对。'
                : '暂时无法核对账号，请稍后重试。'
            );
          } else if (result.status === 'anonymous') notify('已确认当前站点未登录。');
          else if (purpose === 'logout' && result.status === 'same') notify('原站仍然登录，请再次确认退出。');
          else
            notify(
              '当前账号为 ' + (result.session.currentUser?.displayName || result.session.currentUser?.username) + '。'
            );
        }
      });
    },
    [
      isAccountCenterFocused,
      notify,
      openVerificationPage,
      readSessionRuntimeSnapshot,
      reconcileAccountStatus,
      verificationAppActiveRef
    ]
  );
  const startSiteLogout = useCallback(
    async (site: SessionSite) => {
      if (siteLogoutRef.current[site]) {
        notify(`正在退出 ${sourceCatalog[site].label}，请稍候。`);
        return;
      }
      if (readAccountSessionSnapshot(site).logoutPending) {
        const result = await reconcileAccountStatus(site, { foreground: true, yaohuoIdentityOnly: true });
        if (isVerificationRequiredResult(result) && offerAccountVerification(site, 'logout')) return;
        notify(
          result.status === 'anonymous'
            ? '已退出登录。'
            : result.status === 'same'
              ? '原站仍然登录，可以重新退出。'
              : '退出待确认，可稍后再次核对。'
        );
        return;
      }
      const snapshot = readSessionRuntimeSnapshot(site);
      const user = readAccountSessionSnapshot(site).currentUser;
      if (!isConfirmedWritableSnapshot(snapshot) || !user) {
        notify('请先确认当前站点的登录状态。');
        return;
      }
      const owner = authSurfaceLifetimeRef.current.signal;
      const preparation = authSurfacePreparationsRef.current[site];
      const attemptId = `logout-${++siteLogoutSequence.current}`;
      const request = { site, attemptId, submitScript: buildSiteLogoutScript(site, attemptId, user.username) };
      const ownsIdentity = (current: SessionRuntimeSnapshot) =>
        !owner.aborted && siteLogoutRef.current[site]?.request === request && isSameSessionScope(current, snapshot);
      const ownsLogoutIdentity = () => ownsIdentity(readSessionRuntimeSnapshot(site));
      const isCurrent = () => {
        const current = readSessionRuntimeSnapshot(site);
        return (
          ownsIdentity(current) &&
          current.sourceEnabled === true &&
          authSurfacePreparationsRef.current[site] === preparation
        );
      };
      const completion = Promise.withResolvers<void>();
      const scope: SiteLogoutScope = {
        request,
        isCurrent,
        rollBackUnsentLogout: async () => {
          await setLogoutPending(site, false, ownsLogoutIdentity);
        },
        resolve: completion.resolve,
        trace: beginDiagnosticTrace('credential', 'site-logout', { source: site })
      };
      beginAccountSessionClear(site);
      commitSiteLogout({ ...scope, phase: 'preparing' });
      try {
        await ensureNetworkProxyReadyForAuth();
        if (site === 'linuxdo' && isCurrent()) {
          cancelLinuxDoBrowserHandoff();
          await setLinuxDoBarrier(true, 'explicit-clear');
        }
        if (isCurrent() && site === 'nodeseek')
          scope.hadNodeSeekSession = (await readNodeSeekSessionNames())?.includes('session');
        if (isCurrent() && !(await setLogoutPending(site, true, ownsLogoutIdentity)))
          throw new Error('本机退出记录未保存');
        if (isCurrent()) {
          const blockMessage = readLiveNetworkProxyStatus().blockMessage;
          if (blockMessage) throw new Error(blockMessage);
          commitSiteLogout({ ...scope, phase: 'awaiting-dispatch' });
        } else {
          await scope.rollBackUnsentLogout();
          await finishSiteLogout(scope);
        }
      } catch {
        finishDiagnosticTrace(scope.trace, 'failure', { source: site, didAttemptWrite: false });
        await scope.rollBackUnsentLogout().catch(() => undefined);
        notify('未能打开原站的退出会话，请稍后重试。');
        await finishSiteLogout(scope);
      }
      return completion.promise;
    },
    [
      cancelLinuxDoBrowserHandoff,
      commitSiteLogout,
      offerAccountVerification,
      ensureNetworkProxyReadyForAuth,
      finishSiteLogout,
      notify,
      readLiveNetworkProxyStatus,
      readSessionRuntimeSnapshot,
      setLinuxDoBarrier,
      beginAccountSessionClear,
      reconcileAccountStatus,
      setLogoutPending
    ]
  );
  const claimLogoutSubmission = useCallback(
    (request: CleanAuthSubmitRequest) => {
      const current = siteLogoutRef.current[request.site];
      if (!current || current.request !== request) return false;
      if (current.phase === 'submitting') return 'already-sent' as const;
      if (current.phase !== 'awaiting-dispatch' || !current.isCurrent() || readLiveNetworkProxyStatus().blockMessage)
        return false;
      // Once the script is handed to the WebView, interruption cannot prove that the write was unsent.
      commitSiteLogout({ ...current, phase: 'submitting' });
      return true;
    },
    [commitSiteLogout, readLiveNetworkProxyStatus]
  );
  const onSiteLogoutResult = useCallback(
    (result: Stage2ResultMessage) => {
      const current = siteLogoutRef.current[result.site];
      if (
        (current?.phase !== 'awaiting-dispatch' && current?.phase !== 'submitting') ||
        current.request.site !== result.site ||
        current.request.attemptId !== result.attemptId
      )
        return;
      finishDiagnosticTrace(current.trace, result.outcome === 'logout-submit' ? 'success' : 'partial', {
        source: result.site,
        didAttemptWrite: result.writeSent,
        reason: 'reason' in result && result.reason === 'cf-challenge' ? 'verification_required' : undefined,
        status: 'status' in result ? result.status : undefined,
        accountEvidence: result.outcome === 'logout-submit' ? result.receipt : undefined
      });
      commitSiteLogout({ ...current, phase: 'checking', result });
    },
    [commitSiteLogout]
  );
  const verifySiteLogout = useCommittedRef(async (operation: Extract<SiteLogout, { phase: 'checking' }>) => {
    const { site } = operation.request;
    let remotelySignedOut = false;
    let verifyAfterClose = false;
    try {
      const result = operation.result;
      const challenged = 'reason' in result && result.reason === 'cf-challenge';
      if (!result.writeSent) {
        await operation.rollBackUnsentLogout();
        if (challenged && operation.isCurrent()) {
          verifyAfterClose = true;
          return;
        }
        if (operation.isCurrent()) notify(('message' in result && result.message) || '退出请求尚未发送，可以重试。');
        return;
      }
      if (!operation.isCurrent()) return;
      if (result.outcome === 'logout-submit') {
        remotelySignedOut =
          result.receipt === 'discourse-logout' ||
          result.receipt === 'yaohuo-login-form' ||
          (result.receipt === 'nodeseek-response' &&
            operation.hadNodeSeekSession === true &&
            (await readNodeSeekSessionNames())?.length === 0);
      }
      if (!operation.isCurrent()) return;
      if (!remotelySignedOut) {
        const checked = await status.reconcileAccountStatus(site, {
          publishAnonymous: false,
          foreground: true,
          yaohuoIdentityOnly: true
        });
        if (!operation.isCurrent()) return;
        if (checked.status !== 'anonymous') {
          if (checked.status !== 'stale' && (challenged || isVerificationRequiredResult(checked))) {
            verifyAfterClose = true;
            return;
          }
          notify(
            checked.status === 'same' || checked.status === 'changed'
              ? '原站仍然登录，可以重新退出。'
              : '退出待确认，可稍后再次核对。'
          );
          return;
        }
        remotelySignedOut = true;
      }
      const ownsClear = status.beginAccountSessionClear(site);
      if (site === 'linuxdo') cancelLinuxDoBrowserHandoff();
      if (await clearManagedLoginState(site, () => operation.isCurrent() && ownsClear())) notify('已退出登录。');
    } catch {
      if (operation.isCurrent())
        notify(remotelySignedOut ? '原站已退出，本机登录状态清理未完成。' : '暂时无法确认原站是否已退出。');
    } finally {
      const shouldOffer = verifyAfterClose && operation.isCurrent();
      await finishSiteLogout(operation);
      if (shouldOffer && !offerAccountVerification(site, 'logout')) notify('退出需要网站验证，请稍后核对账号。');
    }
  });
  useLogoutCheck(siteLogouts.linuxdo, verifySiteLogout);
  useLogoutCheck(siteLogouts.nodeseek, verifySiteLogout);
  useLogoutCheck(siteLogouts.yaohuo, verifySiteLogout);
  const logoutProxyBlocked = Boolean(webViewBlockMessage || readLiveNetworkProxyStatus().blockMessage);
  useEffect(() => {
    for (const current of Object.values(siteLogouts)) {
      if (siteLogoutRef.current[current.request.site] !== current) continue;
      const { site, attemptId } = current.request;
      const disabled = !enabledSessionSources.includes(site);
      if (!disabled && !logoutProxyBlocked) continue;
      if (current.phase === 'awaiting-dispatch') {
        onSiteLogoutResult({
          type: 'stage2-result',
          site,
          attemptId,
          outcome: 'uncertain',
          reason: 'stale',
          writeSent: false
        });
      } else if (current.phase === 'submitting') {
        finishDiagnosticTrace(current.trace, 'stale', {
          source: current.request.site,
          reason: disabled ? 'source_disabled' : 'stale'
        });
        void finishSiteLogout(current);
      }
    }
  }, [enabledSessionSources, finishSiteLogout, logoutProxyBlocked, onSiteLogoutResult, siteLogouts]);
  const retrySiteRestore = useCallback(
    async (source: SessionSite) => {
      if (isSourceIdentityFailed(source)) retrySessionRestore(source);
      if (readAccountSessionSnapshot(source).restoreFailed) await retryStoredSite(source);
    },
    [isSourceIdentityFailed, retrySessionRestore, retryStoredSite]
  );
  const handleAccountCenterCommand = useCallback(
    async (command: AccountCenterCommand) => {
      if (command.type === 'verify-site') {
        const { site, websiteOnly } = command;
        if (websiteOnly && !websiteOnly.isCurrent()) return;
        const opened = websiteOnly
          ? openVerificationPage({
              purpose: 'website',
              target: site,
              subtitle: '完成网站验证后，请返回原页面重试。',
              actionLabel: '返回原页面',
              isCurrent: websiteOnly.isCurrent
            })
          : offerAccountVerification(site, 'account');
        if (!opened) notify('暂时无法打开网站验证，请稍后重试。');
        return;
      }
      if (command.type === 'check-site') {
        if (isSiteRestoreFailed(command.site)) return retrySiteRestore(command.site);
        if (siteLogoutRef.current[command.site]) {
          notify(`正在退出 ${sourceCatalog[command.site].label}，请稍候。`);
          return;
        }
        // A composer check may finish after navigation. Bind its challenge to the page that started the check.
        const origin = getRecoveryRoute?.()?.key;
        const originIsCurrent = origin ? () => isRecoveryRouteFocused(origin) : isAccountCenterFocused;
        const result = await reconcileAccountStatus(command.site, { foreground: true, yaohuoIdentityOnly: true });
        if (originIsCurrent?.() === false) return;
        if (isVerificationRequiredResult(result) && offerAccountVerification(command.site, 'account', originIsCurrent))
          return;
        if (result.status !== 'stale')
          notify(
            result.status === 'unknown'
              ? '暂时无法核对当前账号，请稍后重试。'
              : result.status === 'anonymous'
                ? '已确认当前站点未登录。'
                : `当前账号为 ${result.session.currentUser?.displayName || result.session.currentUser?.username}。`
          );
        return;
      }
      if (command.type === 'logout-site') {
        await startSiteLogout(command.site);
        return;
      }
      if (
        command.type === 'open-login' ||
        command.type === 'open-login-with-fill' ||
        command.type === 'open-linuxdo-verification'
      ) {
        const site = command.type === 'open-linuxdo-verification' ? 'linuxdo' : command.site;
        const active = customLoginActiveSiteRef.current;
        // Only the account center may switch away from an active login or website check.
        if (
          command.type === 'open-login' &&
          command.origin === 'route' &&
          ((active && active !== site) || activeVerification())
        )
          return;
        if (command.type === 'open-login-with-fill' && active === site) return;
        const blocked = authSurfaceBlockReason(site);
        if (blocked) {
          if (active !== site) notify(blocked);
          return;
        }
      }
      if (command.type === 'open-user') {
        await openUser(command.user, command.initialTab);
        return;
      }
      if (command.type === 'refresh') {
        const blocked = sessionSources.filter(
          (source) => enabledSourcesRef.current.includes(source) && isSiteRestoreFailed(source)
        );
        if (blocked.length) {
          retryStoredAccounts();
          await Promise.all(blocked.map(retrySiteRestore));
          return;
        }
      }
      if (command.type === 'refresh' && (!sessionIdentityReady || !status.hydrated)) {
        if (startupRestoreError) retryStartupRestore();
        return;
      }
      await credentials.handleAccountCenterCommand(command);
    },
    [
      activeVerification,
      credentials,
      getRecoveryRoute,
      isAccountCenterFocused,
      isRecoveryRouteFocused,
      notify,
      reconcileAccountStatus,
      openUser,
      retryStartupRestore,
      retryStoredAccounts,
      authSurfaceBlockReason,
      enabledSourcesRef,
      retrySiteRestore,
      offerAccountVerification,
      openVerificationPage,
      isSiteRestoreFailed,
      sessionIdentityReady,
      startSiteLogout,
      startupRestoreError,
      status.hydrated
    ]
  );
  const rejectReadVerification = useLatestCallback((recovery: ReadRecovery) => {
    if (verificationAppActiveRef.current && recovery.explicit && recovery.isCurrent?.() !== false)
      notify('暂时无法打开网站验证，请稍后重试。');
    recovery.cancel?.();
  });
  const showYaohuoLogin = useLatestCallback((message: string = '请先登录妖火。', recovery?: ReadRecovery) => {
    if (recovery) {
      if (!showReadVerification('yaohuo', recovery)) rejectReadVerification(recovery);
      return;
    }
    void handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo', message, origin: 'route' });
  });
  useCommitRefValue(credentialFailureHandlerRef, credentials.finishCredentialFillForLoginFailure);
  useCommitRefValue(credentialClearIntentHandlerRef, credentials.clearCredentialLoginIntent);
  const requestNodeSeekVerification = useCallback(
    (message = 'NodeSeek 需要完成 Cloudflare 验证', recovery?: ReadRecovery) => {
      const allowed =
        (!recovery ||
          (verificationAppActiveRef.current &&
            !customLoginActiveSiteRef.current &&
            activeVerification() !== 'linuxdo')) &&
        canOpenAuthSurface('nodeseek') &&
        enabledSourcesRef.current.includes('nodeseek');
      if (recovery) {
        const result = requestNodeSeekRecovery(recovery, allowed);
        if (result === 'duplicate') return;
        if (result === 'rejected') return rejectReadVerification(recovery);
      }
      if (allowed) showNodeSeekVerification(message);
    },
    [
      activeVerification,
      canOpenAuthSurface,
      enabledSourcesRef,
      rejectReadVerification,
      requestNodeSeekRecovery,
      verificationAppActiveRef,
      showNodeSeekVerification
    ]
  );
  const checkNodeSeekLoginAndRetry = useCallback(async () => {
    if (
      !verificationAppActiveRef.current ||
      !authSurfaceVisible('nodeseek-login') ||
      !enabledSourcesRef.current.includes('nodeseek')
    )
      return false;
    const surface = authSurfaceRegistryRef.current.active['nodeseek-login'];
    if (surface?.phase !== 'open') return false;
    const operation = beginNodeSeekRecoveryCheck(nodeSeekLoginPanelRequestRef.current);
    if (!operation) return false;
    const { check, recovery } = operation;
    const initial = readSessionRuntimeSnapshot('nodeseek');
    const isCurrent = () =>
      ownsNodeSeekRecoveryCheck(check) &&
      nodeSeekLoginPanelRequestRef.current === check.requestId &&
      verificationAppActiveRef.current &&
      authSurfaceRegistryRef.current.active['nodeseek-login'] === surface &&
      authSurfaceVisible('nodeseek-login') &&
      enabledSourcesRef.current.includes('nodeseek');
    try {
      const accountResult = await account.checkNodeSeekAccount(Boolean(recovery));
      if (!isCurrent()) return false;
      if (
        accountResult.status === 'changed' ||
        (recovery && readSessionRuntimeSnapshot('nodeseek').identityKey !== initial.identityKey)
      ) {
        changeNodeSeekLoginPanel(false, recovery ? 'cancel' : 'success');
        return false;
      }
      if (accountResult.status !== 'same' && !(recovery && accountResult.status === 'anonymous')) return false;
      if (!recovery) {
        changeNodeSeekLoginPanel(false, 'success');
        return true;
      }
      if (recovery.isCurrent && !recovery.isCurrent()) {
        changeNodeSeekLoginPanel(false, 'cancel');
        return false;
      }

      // The retained login view can still change Cookies. Only foreground reads may use this observation.
      const signal = beginNodeSeekRecoveryResume(check, {
        identityKey: initial.identityKey,
        sessionEpoch: initial.sessionEpoch,
        surfaceGeneration: surface.generation
      });
      if (!signal) return false;
      const outcome = await recovery.resume(signal);
      if (signal.aborted || !isCurrent()) return false;
      const resumed = readSessionRuntimeSnapshot('nodeseek');
      if (outcome === 'stale' || !isSameSessionScope(resumed, initial)) {
        changeNodeSeekLoginPanel(false, 'cancel');
        return false;
      }
      if (outcome === 'completed') {
        changeNodeSeekLoginPanel(false, 'success');
        return true;
      }
      if (outcome === 'verification-required') {
        session.updateNodeSeekSession({
          type: 'verification-required',
          message: 'NodeSeek 验证仍未生效，请继续验证后再次检测。'
        });
        notify('NodeSeek 验证仍未生效，请继续验证后再次检测。');
      } else if (outcome === 'failed') {
        notify('NodeSeek 原页面恢复失败，请返回原页面重试。');
      }
      return false;
    } catch (error) {
      if (isCurrent()) notify('NodeSeek 原页面恢复失败：' + errorMessage(error));
      return false;
    } finally {
      settleNodeSeekRecoveryCheck(check);
    }
  }, [
    account,
    beginNodeSeekRecoveryCheck,
    beginNodeSeekRecoveryResume,
    enabledSourcesRef,
    ownsNodeSeekRecoveryCheck,
    settleNodeSeekRecoveryCheck,
    authSurfaceVisible,
    changeNodeSeekLoginPanel,
    notify,
    readSessionRuntimeSnapshot,
    session,
    verificationAppActiveRef
  ]);
  const closePanels = useCallback(() => {
    cancelVerificationPage();
    closeCustomLogin('navigation-away');
    changeNodeSeekLoginPanel(false, 'navigation-away');
    closeNodeImageAuthPanel('navigation-away');
    closeLinuxDoPanel(true, 'navigation-away');
    closeLinuxDoCreditPanel('navigation-away');
    closeStorePanel('navigation-away');
  }, [
    cancelVerificationPage,
    changeNodeSeekLoginPanel,
    closeCustomLogin,
    closeLinuxDoPanel,
    closeLinuxDoCreditPanel,
    closeStorePanel,
    closeNodeImageAuthPanel
  ]);
  const closeTopmostSurface = useCallback(() => {
    if (cancelVerificationPage()) return 'login-panel-closed';
    if (recoveryPanel.phase !== 'idle') {
      if (!linuxDoPanelVisible) return null;
      closeLinuxDoPanel(true, 'hardware-back');
      return 'linuxdo-panel-closed';
    }
    const surface = authSurfaceRegistryRef.current.visible;
    if (!surface) return null;
    closeAuthSurface(surface, 'hardware-back');
    if (surface === 'nodeseek-login') return 'login-panel-closed';
    if (surface === 'nodeimage-auth') return 'image-auth-panel-closed';
    if (surface === 'yaohuo-login') return 'yaohuo-panel-closed';
    return 'linuxdo-panel-closed';
  }, [cancelVerificationPage, closeAuthSurface, closeLinuxDoPanel, linuxDoPanelVisible, recoveryPanel.phase]);

  const reconcileWritableSession = useCallback((source: SessionSite) => reconcileAccountStatusRef.current(source), []);
  const ensureWritableSession = useCallback(
    async (source: SessionSite) => {
      const registry = authSurfaceRegistryRef.current;
      if (hasAuthSurfaceBarrierForSource(registry, source) && !hasOpenAuthSurfaceTicket(registry, source)) {
        assertWritableSessionReconciled(await reconcileWritableSession(source));
      }
      return ensureWritableSessionTicket(
        () => readSessionRuntimeSnapshot(source),
        () => reconcileWritableSession(source)
      );
    },
    [readSessionRuntimeSnapshot, reconcileWritableSession]
  );
  const isWritableSessionTicketCurrent = useCallback(
    (ticket: WritableSessionTicket) => validateWritableSessionTicket(ticket, readSessionRuntimeSnapshot(ticket.source)),
    [readSessionRuntimeSnapshot]
  );
  const readAttendance = useCallback(
    async (ticket: WritableSessionTicket, signal: AbortSignal) => {
      if (signal.aborted || !isWritableSessionTicketCurrent(ticket)) throw new CancelledError();
      const options = nodeSeekAttendanceQuery({
        gateway: readGateway,
        userId: ticket.identityKey.slice('nodeseek:'.length),
        sessionEpoch: ticket.sessionEpoch,
        plan: readGateway.getReadPlan(ticket.source, 'account-data')
      });
      const cancel = () => appQueryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      // The mutation needs a GET started after this check, even when the account page is already refreshing.
      await cancel();
      if (signal.aborted || !isWritableSessionTicketCurrent(ticket)) throw new CancelledError();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await appQueryClient.fetchQuery({ ...options, staleTime: 0 });
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    [isWritableSessionTicketCurrent, readGateway]
  );
  const onAttendanceConfirmed = useCallback(
    (ticket: WritableSessionTicket, current?: number) => {
      if (!isWritableSessionTicketCurrent(ticket)) return;
      const userId = ticket.identityKey.slice('nodeseek:'.length);
      const readPlanScope = readGateway.getReadPlan(ticket.source, 'account-data').cacheScope;
      const accountKey = (kind: 'overview' | 'credits') =>
        forumQueryKeys.accountData({
          source: 'nodeseek',
          kind,
          userId,
          sessionEpoch: ticket.sessionEpoch,
          readPlanScope
        });
      const overviewKey = accountKey('overview');
      if (current !== undefined)
        appQueryClient.setQueryData<NodeSeekAccountOverview>(overviewKey, (previous) =>
          previous ? { ...previous, coin: current } : previous
        );
      void appQueryClient.invalidateQueries({ queryKey: overviewKey, exact: true });
      void appQueryClient.invalidateQueries({ queryKey: accountKey('credits'), exact: true });
    },
    [isWritableSessionTicketCurrent, readGateway]
  );
  const readAttendanceTicket = useCallback((): WritableSessionTicket | null => {
    const snapshot = readSessionRuntimeSnapshot('nodeseek');
    if (!isConfirmedWritableSnapshot(snapshot)) return null;
    return { source: 'nodeseek', identityKey: snapshot.identityKey, sessionEpoch: snapshot.sessionEpoch };
  }, [readSessionRuntimeSnapshot]);
  const nodeSeekCheckIn = useNodeSeekCheckInController({
    currentSessionTicket: readAttendanceTicket(),
    ensureWritableSession,
    fetcher,
    isWritableSessionTicketCurrent,
    getNodeSeekUserAgent,
    notify,
    onConfirmed: onAttendanceConfirmed,
    readAttendance,
    onSessionExpired: handleSessionExpired
  });
  const { observeBoard: observeNodeSeekBoard } = nodeSeekCheckIn;
  const observeAttendance = useCallback(
    (board: NodeSeekAttendanceBoard) => {
      const ticket = readAttendanceTicket();
      if (ticket) observeNodeSeekBoard(board, ticket);
    },
    [observeNodeSeekBoard, readAttendanceTicket]
  );
  const hostElement = createElement(AccountHosts, {
    account,
    blockedMessage: webViewBlockMessage,
    authSurfaceBlockMessages: Object.fromEntries(
      sessionSources.map((source) => [source, authSurfaceBlockMessage(source)])
    ),
    credentials,
    customLogin,
    verificationPage:
      visibleAuthSurface || recoveryPanel.phase !== 'idle' || logoutProxyBlocked ? undefined : verificationPage,
    logouts: logoutProxyBlocked
      ? []
      : Object.values(siteLogouts)
          .filter(
            (op) =>
              (op.phase === 'awaiting-dispatch' || op.phase === 'submitting') &&
              enabledSessionSources.includes(op.request.site)
          )
          .map((op) => ({
            request: op.request,
            onResult: onSiteLogoutResult,
            canSubmit: () => claimLogoutSubmission(op.request)
          })),
    loginNavigation,
    linuxDoCredit,
    storePanel,
    nodeImage,
    session,
    status,
    verification,
    view: {
      checking: checking || nodeSeekChecking,
      checkNodeSeekLoginAndRetry,
      hasPendingNodeSeekRecovery,
      changeNodeSeekLoginPanel,
      linuxDoBrowserWebViewRef,
      linuxDoWebViewError,
      linuxDoWebViewKey,
      linuxDoWebViewRef,
      linuxDoWebViewUserAgent,
      commitLinuxDoWebViewUserAgent,
      commitNodeSeekWebViewUserAgent,
      loadingLinuxDoPage,
      loadingLoginPage,
      mountLinuxDoWebView,
      nodeSeekBrowserWebViewRef,
      nodeSeekWebViewUserAgent,
      setLoadingLoginPage,
      showLinuxDoPanel: linuxDoPanelOpen,
      recoveryPanel,
      inlineRecovery,
      showLoginPanel,
      webViewRef,
      yaohuoDocumentRef
    }
  });

  return {
    read: {
      accountSessionViewModels: status.accountSessionViewModels,
      forumSessionEpochs: session.forumSessionEpochs,
      getLinuxDoUserAgent,
      getNodeSeekUserAgent,
      notificationFetcher: session.nodeSeekFetchWithWebViewFallback,
      notificationPrivateAccessAllowed,
      readGateway,
      reconcileAccountStatus,
      sessionsReady: status.hydrated,
      statusBusy: status.statusBusy
    },
    write: {
      ensureNodeImageApiKey: nodeImage.ensureApiKey,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      onSessionExpired: handleSessionExpired,
      requestAccountRecheck
    },
    center: {
      store,
      linuxDoCredit: {
        open: linuxDoCredit.open,
        connectSilently: linuxDoCredit.connectSilently,
        busy: linuxDoCredit.busy
      },
      account: {
        linuxDoLevelBusy: account.linuxDoLevelBusy,
        linuxDoLevelError: account.linuxDoLevelError,
        linuxDoLevelProfile: account.linuxDoLevelProfile,
        refreshLinuxDoLevel: account.refreshLinuxDoLevel
      },
      nodeSeek: {
        busy: nodeSeekCheckIn.busy,
        state: nodeSeekCheckIn.state,
        checkIn: nodeSeekCheckIn.checkIn,
        observeBoard: observeAttendance
      },
      credentials: {
        credentialSummaries: credentials.credentialSummaries,
        pendingCredentialFillSite: credentials.pendingCredentialFillSite
      },
      handleAccountCenterCommand,
      nodeImage: { key: nodeImage.key }
    },
    hosts: {
      beginLinuxDoPacketAuthorization,
      startupRecovery: startupRestoreError
        ? createElement(RecoverableEmptyState, {
            message: startupRestoreError,
            actionLabel: '重试启动',
            onAction: retryStartupRestore
          })
        : null,
      closePanels,
      closeTopmostSurface,
      element: hostElement,
      linuxDoVerificationVisible: linuxDoPanelVisible,
      showYaohuoLogin,
      requestNodeSeekVerification,
      showLinuxDoVerification,
      surfaces: {
        linuxdo: linuxDoPanelVisible || showLinuxDoCreditPanel || showStorePanel || verificationSource === 'linuxdo',
        linuxdoCredit: showLinuxDoCreditPanel,
        nodeseek: showLoginPanel || verificationSource === 'nodeseek',
        yaohuo: showYaohuoLoginPanel || verificationSource === 'yaohuo'
      }
    }
  };
}
