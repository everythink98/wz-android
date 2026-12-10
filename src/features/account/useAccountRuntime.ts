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
import type { Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { accountQueryKeys, appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { nodeSeekAttendanceQuery } from '@/sources/nodeseek/attendanceQuery';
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
import { sessionSources, sourceCatalog, sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import {
  beginAuthSurface,
  closeOtherAuthSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  finishAuthSurface,
  hasAuthSurfaceBarrierForSource,
  isAuthSurfaceVisible,
  prepareLinuxDoSurfaceOpen,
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
import { useNodeSeekCheckInController } from './useNodeSeekCheckInController';
import { useSessionController } from './useSessionController';
import { useLinuxDoReadingRuntime } from './useLinuxDoReadingRuntime';
import { linuxDoRecoveryScopeKey, useVerificationController } from './useVerificationController';
import { useHiddenBrowserFetchController } from './useHiddenBrowserFetchController';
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
  ({ phase: 'preparing' | 'submitting' } | { phase: 'checking'; result: Stage2ResultMessage });

async function readNodeSeekSessionNames() {
  const cookies = await readManagedCookieHeader(sourceCatalog.nodeseek.baseUrl + '/');
  if (cookies.status === 'ok')
    return cookieNamesFromHeader(cookies.header).filter((name) => ['session', 'connect.sid', 'sid'].includes(name));
}

type NodeSeekLoginCheck = { source: 'nodeseek'; requestId: number };
type LoginPanelCheck = NodeSeekLoginCheck | { source: 'yaohuo'; requestId: number };
type NodeSeekForegroundRead = Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'> & {
  surfaceGeneration: number;
};
type NodeSeekRecoveryIntent =
  | { phase: 'consumed' }
  | { phase: 'pending'; recovery: ReadRecovery }
  | { phase: 'checking'; check: NodeSeekLoginCheck; recovery: ReadRecovery | null }
  | {
      phase: 'resuming';
      check: NodeSeekLoginCheck;
      recovery: ReadRecovery;
      scope: NodeSeekForegroundRead;
      controller: AbortController;
    };

function useNodeSeekRecoveryIntent() {
  const current = useRef<NodeSeekRecoveryIntent>({ phase: 'consumed' });
  const [snapshot, setSnapshot] = useState(current.current);
  const publish = useCallback((next: NodeSeekRecoveryIntent) => {
    const previous = current.current;
    current.current = next;
    if (previous.phase === 'resuming') previous.controller.abort();
    setSnapshot(next);
  }, []);
  useLayoutEffect(
    () => () => {
      const intent = current.current;
      if (intent.phase === 'resuming') intent.controller.abort();
    },
    []
  );
  const request = useCallback(
    (recovery: ReadRecovery) => {
      const intent = current.current;
      const previous = intent.phase === 'consumed' ? null : intent.recovery;
      if (previous && (previous === recovery || previous.isCurrent?.() !== false)) return false;
      publish({ phase: 'pending', recovery });
      previous?.cancel?.();
      return true;
    },
    [publish]
  );
  const begin = useCallback(
    (check: NodeSeekLoginCheck) => {
      const recovery = current.current.phase === 'consumed' ? null : current.current.recovery;
      publish({ phase: 'checking', check, recovery });
      return recovery;
    },
    [publish]
  );
  const owns = useCallback((check: NodeSeekLoginCheck) => {
    const intent = current.current;
    return 'check' in intent && intent.check === check;
  }, []);
  const beginResume = useCallback(
    (check: NodeSeekLoginCheck, scope: NodeSeekForegroundRead) => {
      const intent = current.current;
      if (intent.phase !== 'checking' || intent.check !== check || !intent.recovery) return null;
      const controller = new AbortController();
      publish({ phase: 'resuming', check, recovery: intent.recovery, scope, controller });
      return controller.signal;
    },
    [publish]
  );
  const resumeScope = useCallback((check: NodeSeekLoginCheck) => {
    const intent = current.current;
    return intent.phase === 'resuming' && intent.check === check && !intent.controller.signal.aborted
      ? intent.scope
      : undefined;
  }, []);
  const settle = useCallback(
    (check: NodeSeekLoginCheck) => {
      const intent = current.current;
      if (!('check' in intent) || intent.check !== check) return;
      publish(intent.recovery ? { phase: 'pending', recovery: intent.recovery } : { phase: 'consumed' });
    },
    [publish]
  );
  const clear = useCallback(
    (canceled: boolean) => {
      const intent = current.current;
      if (intent.phase === 'consumed') return;
      publish({ phase: 'consumed' });
      if (canceled) intent.recovery?.cancel?.();
    },
    [publish]
  );
  return {
    pending: snapshot.phase !== 'consumed' && snapshot.recovery !== null,
    request,
    begin,
    owns,
    beginResume,
    resumeScope,
    settle,
    clear
  };
}

export type LinuxDoRecoveryRoute = { key: string; tab: boolean; reading: boolean };
type LinuxDoRecoveryNavigation = {
  getPublishedRoute: () => LinuxDoRecoveryRoute | undefined;
  getRoute: () => LinuxDoRecoveryRoute | undefined;
  hasRoute: (key: string) => boolean;
  subscribe: (listener: () => void) => () => void;
  tabBarHeight?: number;
};

const subscribeToNoRecoveryRoute = () => () => undefined;
let mediaRecheckSequence = 0;

export function useAccountRuntime({
  appActive,
  beforeRequest,
  discourseAuthRedirect = null,
  enabledSources,
  fetcher,
  initialAuthDeepLinkSettled = true,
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
  initialAuthDeepLinkSettled?: boolean;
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
  const enabledSourceMembershipKey = sourceValues.filter((source) => enabledSources.includes(source)).join(',');
  const enabledSessionSources = useMemo(() => {
    const enabledSourceSet = new Set(enabledSourceMembershipKey ? enabledSourceMembershipKey.split(',') : []);
    return sessionSources.filter((source) => enabledSourceSet.has(source));
  }, [enabledSourceMembershipKey]);
  const enabledSessionSourceSet = useMemo(() => new Set(enabledSessionSources), [enabledSessionSources]);
  const enabledSourcesRef = useCommittedRef(enabledSources);
  const getEnabledSources = useCallback(() => enabledSourcesRef.current, [enabledSourcesRef]);
  const webViewRef = useRef<WebView>(null);
  const yaohuoWebViewRef = useRef<WebView>(null);
  const linuxDoWebViewRef = useRef<WebView>(null);
  const nodeSeekBrowserWebViewRef = useRef<WebView>(null);
  const linuxDoBrowserWebViewRef = useRef<WebView>(null);
  const nodeSeekLoginPanelRequestRef = useRef(0);
  const yaohuoLoginPanelRequestRef = useRef(0);
  const checkingRequestIdRef = useRef(0);
  const loginPanelCheckRef = useRef<LoginPanelCheck | null>(null);
  const [loginPanelCheck, setLoginPanelCheck] = useState<LoginPanelCheck | null>(null);
  const publishLoginPanelCheck = useCallback((check: LoginPanelCheck | null) => {
    loginPanelCheckRef.current = check;
    setLoginPanelCheck(check);
  }, []);
  const ownsLoginPanelCheck = useCallback((check: LoginPanelCheck) => loginPanelCheckRef.current === check, []);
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
  const openCustomLoginRef = useRef<(site: SessionSite, fill?: boolean) => boolean>(() => false);
  const closeCustomLoginForSurfaceRef = useRef<(surface: AuthSurface, reason: AuthSurfaceCloseReason) => boolean>(
    () => false
  );
  const customLoginActiveSiteRef = useRef<SessionSite | null>(null);
  const suppressLinuxDoVerificationTicketCloseRef = useRef(false);
  const suppressLinuxDoQueuedFillCancelRef = useRef(false);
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
  const [loadingYaohuoLoginPage, setLoadingYaohuoLoginPage] = useState(true);
  const [loadingLinuxDoPage, setLoadingLinuxDoPage] = useState(true);
  const [linuxDoWebViewError, setLinuxDoWebViewError] = useState('');
  const [linuxDoWebViewKey, setLinuxDoWebViewKey] = useState(0);
  const [mountLinuxDoWebView, setMountLinuxDoWebView] = useState(false);
  const [recoveryPanel, setRecoveryPanel] = useState<import('./useVerificationController').LinuxDoRecoveryPanel>({
    phase: 'idle',
    dedicated: false,
    results: []
  });
  const [linuxDoCookies] = useState(createLinuxDoCookieHandoff);
  useEffect(
    () => () => {
      loginPanelCheckRef.current = null;
      linuxDoCookies.release();
    },
    [linuxDoCookies]
  );
  const [checking, setChecking] = useState(false);
  const [yaohuoLoginPrompt, setYaohuoLoginPrompt] = useState('');
  const handleCredentialLoginWebViewFailure = useCallback(
    (site: CredentialSite, attempt: number, reason: LoginWebViewFailureReason) =>
      credentialFailureHandlerRef.current(site, attempt, reason),
    []
  );
  const handleClearCredentialLoginIntent = useCallback((site: CredentialSite) => {
    credentialClearIntentHandlerRef.current(site);
  }, []);
  const forumSessionEpochsRef = useRef<ForumSessionEpochs>(initialForumSessionEpochs);
  const authSurfaceRegistryRef = useRef(createAuthSurfaceRegistry());
  const authSurfaceLifetimeRef = useRef(new AbortController());
  const siteLogoutSequence = useRef(0);
  const siteLogoutRef = useRef<SiteLogout | null>(null);
  const canOpenAuthSurface = useCallback(() => siteLogoutRef.current === null, []);
  const [siteLogout, setSiteLogout] = useState<SiteLogout | null>(null);
  const commitSiteLogout = useCallback((value: SiteLogout | null) => {
    siteLogoutRef.current = value;
    setSiteLogout(value);
  }, []);
  const authSurfacePreparationsRef = useRef<
    Partial<Record<SessionSite, AuthSurfacePreparation & { ticket: AuthSurfaceTicket; preserveOnCancel: boolean }>>
  >({});
  const [authSurfaceRevision, refreshAuthSurfaces] = useState(0);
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
  const loginUnmountWaiters = useRef({ nodeseek: new Set<() => void>(), yaohuo: new Set<() => void>() });
  const releaseLoginUnmountWaiters = useCallback((source: 'nodeseek' | 'yaohuo') => {
    const waiters = loginUnmountWaiters.current[source];
    waiters.forEach((resolve) => resolve());
    waiters.clear();
  }, []);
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
      (source === 'nodeseek' ? webViewRef : yaohuoWebViewRef).current
        ? new Promise<void>((resolve) => loginUnmountWaiters.current[source].add(resolve))
        : Promise.resolve(),
    [webViewRef, yaohuoWebViewRef]
  );
  const authSurfaceVisible = useCallback(
    (surface: AuthSurface) => isAuthSurfaceVisible(authSurfaceRegistryRef.current, surface),
    []
  );
  const {
    pending: hasPendingNodeSeekRecovery,
    request: requestNodeSeekRecovery,
    begin: beginNodeSeekRecoveryCheck,
    owns: ownsNodeSeekRecoveryCheck,
    beginResume: beginNodeSeekRecoveryResume,
    resumeScope: nodeSeekRecoveryResumeScope,
    settle: settleNodeSeekRecoveryCheck,
    clear: clearNodeSeekRecovery
  } = useNodeSeekRecoveryIntent();
  const cancelLoginPanelCheck = useCallback(
    (source?: 'nodeseek' | 'yaohuo') => {
      if (!loginPanelCheckRef.current || (source && loginPanelCheckRef.current.source !== source)) return;
      if (loginPanelCheckRef.current.source === 'nodeseek') settleNodeSeekRecoveryCheck(loginPanelCheckRef.current);
      publishLoginPanelCheck(null);
      ++checkingRequestIdRef.current;
      setChecking(false);
    },
    [publishLoginPanelCheck, settleNodeSeekRecoveryCheck]
  );
  const beginAccountIdentityCheckRef = useRef<(source: SessionSite, surfaceGeneration?: number) => void>(
    () => undefined
  );
  const reconcileAccountStatusRef = useRef<
    (source: SessionSite, options?: ReconcileAccountStatusOptions) => Promise<AccountReconcileResult>
  >(async () => ({ status: 'stale' }));
  const applyAccountSessionEventRef = useRef<(event: ScopedSiteSessionEvent) => boolean>(() => false);
  const readSessionRuntimeSnapshot = useCallback(
    (source: SessionSite, sourceEnabled = enabledSourcesRef.current.includes(source)): SessionRuntimeSnapshot => {
      const account =
        appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source)) ||
        createAccountSessionSnapshot(source);
      const access = accountSessionAccess(account);
      return {
        source,
        authenticated: access.authenticated,
        authSurfaceOpen:
          sourceEnabled &&
          (siteLogoutRef.current?.request.site === source ||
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
      if (snapshot.source !== 'nodeseek' || !snapshot.authSurfaceOpen) return false;
      const check = loginPanelCheckRef.current;
      if (check?.source !== 'nodeseek') return false;
      const foregroundRead = nodeSeekRecoveryResumeScope(check);
      if (!foregroundRead) return false;
      const surface = authSurfaceRegistryRef.current.active['nodeseek-login'];
      return (
        snapshot.sourceEnabled === true &&
        snapshot.identityTrust === 'confirmed' &&
        verificationAppActiveRef.current &&
        foregroundRead.identityKey === snapshot.identityKey &&
        foregroundRead.sessionEpoch === snapshot.sessionEpoch &&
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
    const snapshot = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('linuxdo'));
    const surface = authSurfaceRegistryRef.current.active['linuxdo-login'];
    // Holding private access after a failed write does not retire a retry for the same identity.
    return linuxDoRecoveryScopeKey(
      surface?.phase === 'open' && surface.identityKey === runtime.identityKey && snapshot?.handoffPending
        ? { ...runtime, identityTrust: snapshot.identityTrust }
        : runtime
    );
  }, [readSessionRuntimeSnapshot]);
  const getWebViewPreparation = useCallback((source: SessionSite) => {
    const preparation = authSurfacePreparationsRef.current[source];
    if (!preparation) return undefined;
    const { surface, generation } = preparation.ticket;
    const active = authSurfaceRegistryRef.current.active[surface];
    return active?.phase === 'open' && active.generation === generation ? preparation : undefined;
  }, []);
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
          refreshAuthSurfaces((revision) => revision + 1);
        },
        () => {
          preparation.failed('登录会话保存失败，请关闭后重试');
          if (!isCurrent()) return;
          if (surface === `${source}-login`) credentialClearIntentHandlerRef.current(source, 'storage_error');
          refreshAuthSurfaces((revision) => revision + 1);
          notifyRef.current(preparation.error);
        }
      );
    },
    [getWebViewPreparation, notifyRef]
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
      siteLogoutRef.current?.resolve();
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
        refreshAuthSurfaces((revision) => revision + 1);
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
        createAuthSurfacePreparation(inheritedAdmission, markAccountSessionHandoffPending(source)),
        {
          ticket,
          preserveOnCancel:
            surface === 'linuxdo-login' && !account.authSurfaceOpen && account.identityTrust !== 'unknown'
        }
      );
      authSurfacePreparationsRef.current[source] = preparation;
      watchAuthSurfacePreparation(preparation, owner);
      refreshAuthSurfaces((revision) => revision + 1);
      if (checkIdentity) beginAccountIdentityCheckRef.current(source, ticket.generation);
      return ticket;
    },
    [getWebViewPreparation, linuxDoCookies, readSessionRuntimeSnapshot, watchAuthSurfacePreparation]
  );
  const hasOpenLinuxDoSurface = useCallback(() => {
    const registry = authSurfaceRegistryRef.current;
    return (
      siteLogoutRef.current?.request.site === 'linuxdo' ||
      isAuthSurfaceVisible(registry, 'linuxdo-login') ||
      Object.values(registry.active).some((ticket) => ticket?.source === 'linuxdo' && ticket.phase === 'open')
    );
  }, []);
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
  const readingVerificationRef = useRef<(recovery: LinuxDoReadingRecovery) => void>(() => undefined);
  const finishAuthSurfaceTicket = useCallback(
    (
      surface: AuthSurface,
      reason: AuthSurfaceCloseReason,
      options?: AuthSurfaceHandoff & {
        parentTraceId?: string;
        onVerificationRequired?: (ticket: AuthSurfaceTicket) => boolean;
        untouchedLogin?: boolean;
      }
    ) => {
      const wasVisible = isAuthSurfaceVisible(authSurfaceRegistryRef.current, surface);
      const ticket = finishAuthSurface(authSurfaceRegistryRef.current, surface, reason, true, {
        handoffOwner: options?.handoffOwner
      });
      if (!ticket && !wasVisible) return null;
      refreshAuthSurfaces((revision) => revision + 1);
      if (!ticket?.shouldReconcile) {
        if (surface.startsWith('linuxdo-'))
          void handoffLinuxDoCookies(options?.parentTraceId).catch((error) => {
            if (!isCancelledError(error)) notify('登录会话交接未完成，请刷新账号页面重试。');
          });
        return null;
      }
      const reconciliation = Promise.resolve()
        .then(() =>
          authSurfaceRegistryRef.current.active[surface]?.generation === ticket.generation &&
          !(ticket.source === 'linuxdo' && isAuthSurfaceVisible(authSurfaceRegistryRef.current, 'linuxdo-login')) &&
          !Object.values(authSurfaceRegistryRef.current.active).some(
            (active) => active?.source === ticket.source && active.phase === 'open'
          )
            ? reconcileAccountStatusRef.current(ticket.source, {
                surfaceGeneration: ticket.generation,
                untouchedLogin: options?.untouchedLogin
              })
            : ({ status: 'stale' } as const)
        )
        .catch((error): AccountReconcileResult =>
          isCancelledError(error)
            ? { status: 'stale' }
            : {
                status: 'unknown',
                error: errorMessage(error),
                errorInfo: sourceErrorFromUnknown(ticket.source, error)
              }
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
    [handoffLinuxDoCookies, notify]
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
        current.authSurfaceOpen ||
        (current.identityTrust !== 'confirmed' &&
          !appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source))?.logoutPending) ||
        current.sessionEpoch !== requestSessionEpoch ||
        current.sourceEnabled === false
      )
        return false;
      try {
        const result = await reconcileAccountStatusRef.current(source, {
          parentTraceId,
          ...(source === 'linuxdo'
            ? {
                prepareReadRecheck: () => {
                  const snapshot = readSessionRuntimeSnapshot(source);
                  if (
                    snapshot.sessionEpoch !== requestSessionEpoch ||
                    snapshot.identityKey !== current.identityKey ||
                    snapshot.authSurfaceOpen ||
                    snapshot.sourceEnabled === false
                  )
                    throw new CancelledError();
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
        const confirmed = readSessionRuntimeSnapshot(source);
        return (
          result.status === 'same' &&
          confirmed.sessionEpoch === requestSessionEpoch &&
          confirmed.identityKey === current.identityKey &&
          !confirmed.authSurfaceOpen &&
          confirmed.sourceEnabled !== false
        );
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
        current.authSurfaceOpen ||
        current.identityTrust !== 'confirmed' ||
        current.sessionEpoch !== requestSessionEpoch ||
        current.sourceEnabled === false
      ) {
        return;
      }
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
  const { handleLinuxDoBrowserFetchMessage, handleNodeSeekBrowserFetchMessage } = useHiddenBrowserFetchController({
    completeLinuxDoBrowserFetch: session.completeLinuxDoBrowserFetch,
    completeNodeSeekBrowserFetch: session.completeNodeSeekBrowserFetch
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
        ).catch((error) => {
          if (!isCancelledError(error)) notify('登录会话交接未完成，请刷新账号页面重试。');
        });
      }
    },
    [
      notify,
      commitAccountStatusChange,
      cancelLinuxDoBrowserHandoff,
      enabledSourcesRef,
      hasOpenLinuxDoSurface,
      linuxDoCookies,
      setLinuxDoBarrier
    ]
  );
  const { clearLinuxDoLoginState, clearNodeSeekLoginState, clearYaohuoLoginState } = session;
  const clearLoggedOutSite = useCallback(
    (site: SessionSite, isCurrent: () => boolean) => {
      if (site === 'linuxdo') return clearLinuxDoLoginState(isCurrent);
      if (site === 'nodeseek') return clearNodeSeekLoginState(isCurrent);
      return clearYaohuoLoginState(isCurrent);
    },
    [clearLinuxDoLoginState, clearNodeSeekLoginState, clearYaohuoLoginState]
  );
  const status = useAccountStatusController({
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
  const retryStoredAccounts = status.retryStoredAccounts;
  const retryStartupRestore = useCallback(() => {
    retrySessionRestore();
    retryStoredAccounts();
  }, [retrySessionRestore, retryStoredAccounts]);
  const reconcileAccountStatusBase = status.reconcileAccountStatus;
  const settleAccountSessionHandoff = status.settleAccountSessionHandoff;
  const reconcileAccountStatus = useCallback(
    async (source: SessionSite, options?: ReconcileAccountStatusOptions): Promise<AccountReconcileResult> => {
      if (!enabledSourcesRef.current.includes(source)) return { status: 'stale' };
      if (siteLogoutRef.current?.request.site === source) return { status: 'stale' };
      if (!isSourceIdentityReady(source) || !status.hydrated) {
        const error = new Error('本地登录身份尚未就绪，请稍后重试');
        return { status: 'unknown', error: error.message, errorInfo: sourceErrorFromUnknown(source, error) };
      }
      const onlyTickets = options?.onlyTickets;
      const tickets = Object.values(authSurfaceRegistryRef.current.active).filter(
        (ticket) =>
          ticket?.source === source &&
          ticket.phase === 'reconciling' &&
          (!onlyTickets ||
            onlyTickets.some(
              (claimed) => claimed.surface === ticket.surface && claimed.generation === ticket.generation
            ))
      );
      const completion = options?.completeOpenHandoff;
      const acceptLogin = typeof completion === 'function' ? completion : undefined;
      const ownsOpenHandoff = () => Boolean(acceptLogin) === (customLoginActiveSiteRef.current === source);
      const surfaceGeneration = options?.surfaceGeneration;
      const openHandoff =
        completion && ownsOpenHandoff()
          ? Object.values(authSurfaceRegistryRef.current.active).find(
              (ticket) =>
                ticket?.source === source &&
                ticket.phase === 'open' &&
                (!acceptLogin || ticket.surface === `${source}-login`) &&
                (surfaceGeneration === undefined || ticket.generation === surfaceGeneration)
            )
          : undefined;
      if (acceptLogin && !openHandoff) return { status: 'stale' };
      const needsHandoff = source === 'linuxdo' && (tickets.length > 0 || Boolean(openHandoff));
      const needsLoginUnmount = source !== 'linuxdo' && tickets.some((ticket) => ticket.surface === source + '-login');
      const cookieGeneration = linuxDoCookies.barrierGeneration;
      const preparation = authSurfacePreparationsRef.current[source];
      const owner = authSurfaceLifetimeRef.current.signal;
      const hasOpenSurface = () =>
        Object.values(authSurfaceRegistryRef.current.active).some(
          (ticket) => ticket?.source === source && ticket.phase === 'open' && ticket !== openHandoff
        );
      const hasUnclaimedReconcilingTicket = () =>
        Object.values(authSurfaceRegistryRef.current.active).some(
          (ticket) =>
            ticket?.source === source &&
            ticket.phase === 'reconciling' &&
            !tickets.some((claimed) => claimed.surface === ticket.surface && claimed.generation === ticket.generation)
        );
      const canCompleteHandoff = () => !hasOpenSurface() && !hasUnclaimedReconcilingTicket();
      const isCurrent = () =>
        !owner.aborted &&
        enabledSourcesRef.current.includes(source) &&
        authSurfacePreparationsRef.current[source] === preparation &&
        (!openHandoff ||
          (ownsOpenHandoff() && authSurfaceRegistryRef.current.active[openHandoff.surface] === openHandoff)) &&
        tickets.every((ticket) => {
          const current = authSurfaceRegistryRef.current.active[ticket.surface];
          return !current || current.generation === ticket.generation;
        });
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
                (ticket) => ticket.surface === 'linuxdo-login' && ticket.generation === preparation.ticket.generation
              )
            : undefined;
        if (untouchedTicket) await handoffLinuxDoCookies();
        if (!isCurrent()) return { status: 'stale' };
        const snapshot = untouchedTicket
          ? appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source))
          : undefined;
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
              }
              const clearingGeneration = linuxDoCookies.barrierGeneration;
              try {
                return await clearLoggedOutSite(source, current);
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
                    if (needsHandoff) await handoffLinuxDoCookies();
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
        if (needsHandoff && (result.status === 'same' || result.status === 'changed' || result.status === 'anonymous'))
          await handoffLinuxDoCookies();
        if (!isCurrent()) return { status: 'stale' };
      } catch (error) {
        return isCancelledError(error) || !isCurrent()
          ? { status: 'stale' }
          : { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(source, error) };
      }
      if (result.status === 'same' || result.status === 'changed' || result.status === 'anonymous') {
        if (acceptLogin && !acceptLogin(result)) return result;
        const snapshot = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source));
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
          const ownsSnapshot = () =>
            isCurrent() &&
            canCompleteHandoff() &&
            (!acceptLogin || acceptLogin(result)) &&
            appQueryClient.getQueryData(accountQueryKeys.snapshot(source)) === snapshot;
          // A replacement surface needs its own marker once this save can clear the current one.
          preparation?.settling();
          const persisted = snapshot && (await saveAccountSessionSnapshot(snapshot, ownsSnapshot).catch(() => false));
          if (!isCurrent() || !canCompleteHandoff() || (acceptLogin && !acceptLogin(result)))
            return { status: 'stale' };
          const committed = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source));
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
        let released = false;
        for (const ticket of tickets) {
          released = releaseAuthSurface(authSurfaceRegistryRef.current, ticket.surface, ticket.generation) || released;
        }
        if (released) refreshAuthSurfaces((revision) => revision + 1);
      }
      return result;
    },
    [
      awaitLoginUnmount,
      cancelLinuxDoBrowserHandoff,
      clearLoggedOutSite,
      enabledSourcesRef,
      handoffLinuxDoCookies,
      hasOpenLinuxDoSurface,
      isSourceIdentityReady,
      linuxDoCookies,
      reconcileAccountStatusBase,
      settleAccountSessionHandoff,
      status.hydrated
    ]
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
  useEffect(() => {
    if (!appActive || !status.hydrated || !initialAuthDeepLinkSettled) return;
    for (const source of sessionSources) {
      const account = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source));
      if (
        account?.logoutPending &&
        !account.handoffPending &&
        !readSessionRuntimeSnapshot(source).authSurfaceOpen &&
        enabledSourcesRef.current.includes(source) &&
        isSourceIdentityReady(source)
      ) {
        void reconcileAccountStatusRef.current(source, { yaohuoIdentityOnly: true });
      }
    }
  }, [
    appActive,
    status.hydrated,
    initialAuthDeepLinkSettled,
    enabledSourcesRef,
    isSourceIdentityReady,
    readSessionRuntimeSnapshot
  ]);
  const handledInterruptedSourcesRef = useRef(new Set<SessionSite>());
  useEffect(() => {
    if (!status.hydrated || !initialAuthDeepLinkSettled) return;
    for (const source of status.interruptedSources) {
      if (!enabledSessionSourceSet.has(source)) {
        // Re-enabling a source leaves its handoff pending for explicit confirmation.
        handledInterruptedSourcesRef.current.add(source);
        continue;
      }
      if (!appActive || !isSourceIdentityReady(source) || handledInterruptedSourcesRef.current.has(source)) continue;
      if (
        !appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source))?.handoffPending ||
        Object.values(authSurfaceRegistryRef.current.active).some(
          (ticket) => ticket?.source === source && ticket.phase === 'open'
        )
      )
        continue;
      handledInterruptedSourcesRef.current.add(source);
      void reconcileAccountStatus(source);
    }
  }, [
    appActive,
    authSurfaceRevision,
    enabledSessionSourceSet,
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
    access: readSessionRuntimeSnapshot('nodeseek', enabledSessionSourceSet.has('nodeseek')),
    beginSurface: beginNodeImageSurface,
    finishSurface: finishNodeImageSurface,
    notify,
    prepareSurfaceOpen: prepareNodeImageSurface,
    readRuntime: readNodeImageRuntime,
    reconcileAccountStatus: reconcileNodeImageAccount,
    surfaceVisible: showNodeImagePanel,
    webViewBlocked: Boolean(webViewBlockMessage || authSurfaceBlockMessage('nodeseek'))
  });
  const closeYaohuoLoginPanel = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button') => {
      if (!authSurfaceVisible('yaohuo-login')) return;
      cancelLoginPanelCheck('yaohuo');
      handleClearCredentialLoginIntent('yaohuo');
      yaohuoLoginPanelRequestRef.current += 1;
      yaohuoWebViewRef.current?.stopLoading();
      setYaohuoLoginPrompt('');
      setLoadingYaohuoLoginPage(false);
      finishAuthSurfaceTicket('yaohuo-login', reason);
    },
    [authSurfaceVisible, cancelLoginPanelCheck, finishAuthSurfaceTicket, handleClearCredentialLoginIntent]
  );
  const changeYaohuoLoginPanel = useCallback(
    (visible: boolean, closeReason: AuthSurfaceCloseReason = 'close-button') => {
      if (visible) {
        if (!enabledSessionSourceSet.has('yaohuo')) return;
        if (authSurfaceVisible('yaohuo-login')) return;
        if (!prepareAuthSurfaceOpenRef.current('yaohuo-login')) return;
        beginAuthSurfaceTicket('yaohuo-login', 'yaohuo');
        yaohuoLoginPanelRequestRef.current += 1;
        setLoadingYaohuoLoginPage(true);
        yaohuoWebViewRef.current?.reload();
        return;
      }
      closeYaohuoLoginPanel(closeReason);
    },
    [authSurfaceVisible, beginAuthSurfaceTicket, closeYaohuoLoginPanel, enabledSessionSourceSet]
  );
  const changeNodeSeekLoginPanel = useCallback(
    (visible: boolean, closeReason: AuthSurfaceCloseReason = 'close-button') => {
      if (visible && (!canOpenAuthSurface() || !enabledSessionSourceSet.has('nodeseek'))) return;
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
        cancelLoginPanelCheck('nodeseek');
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
      enabledSessionSourceSet,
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
      refreshAuthSurfaces((revision) => revision + 1);
    },
    [beginAuthSurfaceTicket, linuxDoCookies]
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
  const linuxDoWebViewMounts = useRef<{ account: boolean; customAccount: boolean; packet: number | null }>({
    account: false,
    customAccount: false,
    packet: null
  });
  const handleCustomLoginLinuxDoMountChange = useCallback(
    (mounted: boolean) => {
      const mounts = linuxDoWebViewMounts.current;
      mounts.customAccount = mounted;
      linuxDoCookies.observeMount(mounts.account || mounts.customAccount || mounts.packet !== null);
    },
    [linuxDoCookies]
  );
  const packetAuthorizationRef = useRef<LinuxDoPacketAuthorization | null>(null);
  const beginLinuxDoPacketAuthorization = useCallback(() => {
    const account = readSessionRuntimeSnapshot('linuxdo');
    if (
      !account.authenticated ||
      account.identityTrust !== 'confirmed' ||
      account.authSurfaceOpen ||
      account.sourceEnabled === false
    )
      return null;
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
        linuxDoCookies.observeMount(mounts.account || mounts.customAccount || mounts.packet !== null);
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
            latest.authenticated &&
            latest.identityTrust === 'confirmed' &&
            latest.sourceEnabled !== false &&
            !latest.authSurfaceOpen &&
            latest.identityKey === ticket.identityKey &&
            latest.sessionEpoch === ticket.sessionEpoch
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
    linuxDoCookies,
    prepareLinuxDoCookieResponseBarrier,
    readSessionRuntimeSnapshot
  ]);
  const beginLinuxDoCreditSurface = useCallback(
    (mode: 'manual' | 'silent') => beginAuthSurfaceTicket('linuxdo-credit', 'linuxdo', false, mode === 'manual'),
    [beginAuthSurfaceTicket]
  );
  const canStartLinuxDoCreditSilent = useCallback(
    () => canOpenAuthSurface() && authSurfaceRegistryRef.current.visible === null,
    [canOpenAuthSurface]
  );
  const prepareLinuxDoCreditSurface = useCallback(() => prepareAuthSurfaceOpenRef.current('linuxdo-credit'), []);
  const readLinuxDoCreditRuntime = useCallback(
    () => readSessionRuntimeSnapshot('linuxdo'),
    [readSessionRuntimeSnapshot]
  );
  const getRecoveryRoute = recoveryNavigation?.getRoute;
  const hasRecoveryRoute = recoveryNavigation?.hasRoute;
  const isRecoveryRouteFocused = useCallback((key: string) => getRecoveryRoute?.()?.key === key, [getRecoveryRoute]);
  const verification = useVerificationController({
    fetcher,
    getLinuxDoSurfaceGeneration,
    onRecoveryStateChanged: setRecoveryPanel,
    getRecoveryScope: getLinuxDoRecoveryScope,
    awaitLinuxDoWebViewUnmount: linuxDoCookies.awaitUnmount,
    awaitLinuxDoCookieHandoff: linuxDoCookies.settled,
    handoffLinuxDoCookies,
    canOpenLinuxDoPanel: () =>
      canOpenAuthSurface() && verificationAppActiveRef.current && enabledSourcesRef.current.includes('linuxdo'),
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
    onQueuedLinuxDoLoginCanceled: () => {
      if (suppressLinuxDoQueuedFillCancelRef.current) return;
      handleClearCredentialLoginIntent('linuxdo');
    },
    onBeforeLinuxDoSurfaceOpened: () => {
      if (customLoginActiveSiteRef.current === 'linuxdo') {
        closeCustomLoginForSurfaceRef.current('linuxdo-login', 'switch-surface');
      }
      prepareAuthSurfaceOpenRef.current('linuxdo-login');
    },
    onLoginWebViewFailure: handleCredentialLoginWebViewFailure,
    onLinuxDoSurfaceClosed: ({ authoritativeResult, reason, parentTraceId }) => {
      if (!suppressLinuxDoQueuedFillCancelRef.current) {
        handleClearCredentialLoginIntent('linuxdo');
      }
      if (suppressLinuxDoVerificationTicketCloseRef.current) return;
      const initializationIncomplete = !authoritativeResult && reason === 'initialization-incomplete';
      const registry = authSurfaceRegistryRef.current;
      const login = registry.active['linuxdo-login'];
      const companions = takeLinuxDoCompanionHandoffs(registry);
      if (initializationIncomplete && (login?.phase === 'open' || companions.length)) {
        beginAccountIdentityCheckRef.current('linuxdo', ++registry.generation);
        applyAccountSessionEventRef.current({
          site: 'linuxdo',
          type: 'check-failed',
          message: '网站登录初始化尚未完成，请重新打开登录页后检测登录。'
        });
      }
      const reconciliation = finishAuthSurfaceTicket(
        'linuxdo-login',
        authoritativeResult ? 'authoritative-recovery' : reason,
        { parentTraceId }
      );
      if (initializationIncomplete) {
        if (companions.length)
          void handoffLinuxDoCookies(parentTraceId).then(
            () => {
              for (const ticket of companions)
                releaseAuthSurface(authSurfaceRegistryRef.current, ticket.surface, ticket.generation);
              refreshAuthSurfaces((revision) => revision + 1);
            },
            () => undefined
          );
        return;
      }
      if (!reconciliation && companions.length && enabledSourcesRef.current.includes('linuxdo')) {
        // Dedicated reading verification has no account ticket. Settle the companion surfaces it replaced.
        linuxDoCookies.reconcileCompanions(async () => {
          const registry = authSurfaceRegistryRef.current;
          if (
            !companions.every(
              (ticket) =>
                registry.active[ticket.surface]?.generation === ticket.generation &&
                registry.active[ticket.surface]?.phase === 'reconciling'
            ) ||
            isAuthSurfaceVisible(registry, 'linuxdo-login') ||
            Object.values(registry.active).some((active) => active?.source === 'linuxdo' && active.phase === 'open')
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
      if (authoritativeResult)
        void linuxDoCookies.settled().then(
          () => reading.verified(),
          () => undefined
        );
    },
    onLinuxDoSurfaceOpened: handleLinuxDoSurfaceOpened,
    prepareLinuxDoCookieResponseBarrier,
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
              registry.active['linuxdo-credit']?.phase !== 'reconciling' ||
              current.identityKey !== ticket.identityKey ||
              current.sessionEpoch !== ticket.sessionEpoch ||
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
  const mountedLinuxDoCreditWebView = Boolean(linuxDoCredit.panel.document) && !webViewBlockMessage;
  useLayoutEffect(() => {
    const mounts = linuxDoWebViewMounts.current;
    mounts.account = mountLinuxDoWebView || mountedLinuxDoCreditWebView;
    linuxDoCookies.observeMount(mounts.account || mounts.customAccount || mounts.packet !== null);
  }, [linuxDoCookies, mountLinuxDoWebView, mountedLinuxDoCreditWebView]);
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
      if (!canOpenAuthSurface() || (getRecoveryRoute && !route?.reading)) {
        deferredReadingRecovery.current = recovery;
        return;
      }
      deferredReadingRecovery.current = null;
      void openLinuxDoVerification('阅读记录同步需要完成 Cloudflare 验证', recovery, route?.key);
    },
    [canOpenAuthSurface, getRecoveryRoute, openLinuxDoVerification]
  );
  useCommitRefValue(readingVerificationRef, showReadingVerification);
  useEffect(() => {
    const pending = deferredReadingRecovery.current;
    if (pending && !siteLogout && appActive && (!getRecoveryRoute || recoveryRoute?.reading)) {
      deferredReadingRecovery.current = null;
      showReadingVerification(pending);
    }
  }, [appActive, getRecoveryRoute, recoveryRoute, showReadingVerification, siteLogout]);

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
  const linuxDoSourceEnabled = enabledSessionSourceSet.has('linuxdo');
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
  const closeAuthSurface = useCallback(
    (surface: AuthSurface, reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => {
      if (closeCustomLoginForSurfaceRef.current(surface, reason)) return;
      if (surface === 'linuxdo-login') closeLinuxDoPanel(true, reason);
      else if (surface === 'linuxdo-credit') closeLinuxDoCreditPanel(reason, handoff);
      else if (surface === 'linuxdo-packet') void packetAuthorizationRef.current?.close(reason, handoff);
      else if (surface === 'nodeimage-auth') closeNodeImageAuthPanel(reason);
      else if (surface === 'nodeseek-login') changeNodeSeekLoginPanel(false, reason);
      else closeYaohuoLoginPanel(reason);
    },
    [
      changeNodeSeekLoginPanel,
      closeLinuxDoPanel,
      closeLinuxDoCreditPanel,
      closeNodeImageAuthPanel,
      closeYaohuoLoginPanel
    ]
  );
  const prepareAuthSurfaceOpen = useCallback(
    (openingSurface: AuthSurface) => {
      if (!canOpenAuthSurface()) return false;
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
    if (!enabledSessionSourceSet.has('nodeseek')) {
      closeCustomLoginForSurfaceRef.current('nodeseek-login', 'source-disabled');
      changeNodeSeekLoginPanel(false, 'source-disabled');
      closeNodeImageAuthPanel('source-disabled');
    }
    if (!enabledSessionSourceSet.has('yaohuo')) {
      closeCustomLoginForSurfaceRef.current('yaohuo-login', 'source-disabled');
      closeYaohuoLoginPanel('source-disabled');
    }
    if (!enabledSessionSourceSet.has('linuxdo')) {
      discardLinuxDoHandoffs(authSurfaceRegistryRef.current);
      closeCustomLoginForSurfaceRef.current('linuxdo-login', 'source-disabled');
      closeLinuxDoPanel(true, 'source-disabled');
      closeLinuxDoCreditPanel('source-disabled');
      void packetAuthorizationRef.current?.close('source-disabled');
    }
  }, [
    changeNodeSeekLoginPanel,
    closeLinuxDoPanel,
    closeLinuxDoCreditPanel,
    closeNodeImageAuthPanel,
    closeYaohuoLoginPanel,
    enabledSessionSourceSet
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
        return await session.clearLinuxDoLoginState(isCurrent);
      } catch (error) {
        if (!isCurrent()) return false;
        verification.setLinuxDoWebViewErrorForSession('登录清理未完成，请重新打开登录页后重试。', documentKey);
        throw error;
      }
    }
    return source === 'nodeseek'
      ? session.clearNodeSeekLoginState(isCurrent)
      : session.clearYaohuoLoginState(isCurrent);
  };
  const account = useAccountController({
    checkingRequestIdRef,
    clearLinuxDoLoginState: () => clearLoginState('linuxdo'),
    clearNodeSeekLoginState: () => clearLoginState('nodeseek'),
    clearYaohuoLoginState: () => clearLoginState('yaohuo'),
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
    readGateway,
    showLoginPanel,
    showYaohuoLoginPanel,
    webViewRef,
    yaohuoLoginPanelRequestRef,
    yaohuoWebViewRef
  });
  const openCustomLoginBridge = useCallback(
    (site: SessionSite, fill = false) => openCustomLoginRef.current(site, fill),
    []
  );
  const credentials = useAccountCredentialController({
    changeLinuxDoPanel: verification.changeLinuxDoPanel,
    changeNodeSeekLoginPanel,
    changeYaohuoLoginPanel,
    canPrepareCredentialFill: (site) => enabledSourcesRef.current.includes(site) && !getWebViewPreparation(site)?.error,
    notify,
    openCustomLogin: openCustomLoginBridge,
    refreshAccountStatus: (onSiteChecked) =>
      status.refreshAccountStatus({
        onSiteChecked,
        reconcile: (site) => reconcileAccountStatus(site, { foreground: true })
      }),
    setYaohuoLoginPrompt,
    webViewBlockMessage
  });
  const readAccountSessionSnapshot = useCallback(
    (source: SessionSite) =>
      appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source)) ||
      createAccountSessionSnapshot(source),
    []
  );
  const handleCustomLoginActiveSiteChange = useCallback((activeSite: SessionSite | null) => {
    customLoginActiveSiteRef.current = activeSite;
  }, []);
  const prepareCustomLoginSurfaceOpen = useCallback(
    (surface: AuthSurface) => {
      prepareAuthSurfaceOpen(surface);
      if (surface === 'linuxdo-login') {
        const handOverOpenTicket =
          isLinuxDoPanelVisible() && authSurfaceRegistryRef.current.active['linuxdo-login']?.phase === 'open';
        suppressLinuxDoQueuedFillCancelRef.current = true;
        suppressLinuxDoVerificationTicketCloseRef.current = handOverOpenTicket;
        try {
          closeLinuxDoPanel(true, 'switch-surface');
        } finally {
          suppressLinuxDoVerificationTicketCloseRef.current = false;
          suppressLinuxDoQueuedFillCancelRef.current = false;
        }
      } else if (surface === 'nodeseek-login') {
        if (authSurfaceVisible('nodeseek-login') && customLoginActiveSiteRef.current !== 'nodeseek') {
          changeNodeSeekLoginPanel(false, 'switch-surface');
        }
      } else if (surface === 'yaohuo-login') {
        if (authSurfaceVisible('yaohuo-login') && customLoginActiveSiteRef.current !== 'yaohuo') {
          closeYaohuoLoginPanel('switch-surface');
        }
      }
    },
    [
      authSurfaceVisible,
      changeNodeSeekLoginPanel,
      closeLinuxDoPanel,
      closeYaohuoLoginPanel,
      isLinuxDoPanelVisible,
      prepareAuthSurfaceOpen
    ]
  );
  const finishCustomLoginSurfaceTicket = useCallback(
    (
      surface: AuthSurface,
      reason: AuthSurfaceCloseReason,
      options?: AuthSurfaceHandoff & { parentTraceId?: string; untouchedLogin?: boolean }
    ) => {
      if (surface !== 'linuxdo-login') {
        return finishAuthSurfaceTicket(surface, reason, options);
      }
      if (reason !== 'initialization-incomplete') {
        const result = finishAuthSurfaceTicket('linuxdo-login', reason, options);
        if (reason === 'authoritative-recovery') {
          void linuxDoCookies.settled().then(
            () => reading.verified(),
            () => undefined
          );
        }
        return result;
      }
      const registry = authSurfaceRegistryRef.current;
      const login = registry.active['linuxdo-login'];
      const companions = takeLinuxDoCompanionHandoffs(registry);
      if (login?.phase === 'open' || companions.length) {
        beginAccountIdentityCheckRef.current('linuxdo', ++registry.generation);
        applyAccountSessionEventRef.current({
          site: 'linuxdo',
          type: 'check-failed',
          message: '网站登录初始化尚未完成，请重新打开登录页后检测登录。'
        });
      }
      finishAuthSurfaceTicket('linuxdo-login', 'initialization-incomplete', options);
      if (companions.length) {
        void handoffLinuxDoCookies(options?.parentTraceId).then(
          () => {
            for (const ticket of companions) {
              releaseAuthSurface(authSurfaceRegistryRef.current, ticket.surface, ticket.generation);
            }
            refreshAuthSurfaces((revision) => revision + 1);
          },
          () => undefined
        );
      }
      return null;
    },
    [finishAuthSurfaceTicket, handoffLinuxDoCookies, linuxDoCookies, reading]
  );
  const customLogin = useCustomLoginController({
    appActive,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    canOpenAuthSurface,
    canPrepareCredentialFill: (site) => enabledSourcesRef.current.includes(site) && !getWebViewPreparation(site)?.error,
    clearCredentialLoginIntent: credentials.clearCredentialLoginIntent,
    clearLoginState,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    credentialSummaries: credentials.credentialSummaries,
    enabledSourcesRef,
    ensureNetworkProxyReady: ensureNetworkProxyReadyForAuth,
    fetcher,
    fillNativeForm: credentials.fillNativeForm,
    finishAuthSurfaceTicket: finishCustomLoginSurfaceTicket,
    getWebViewPreparation,
    handoffLinuxDoCookies,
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
    if (!customLogin.visible || !customLogin.site || `${customLogin.site}-login` !== surface) return false;
    closeCustomLogin(reason);
    return true;
  });
  const handledAuthRedirectIdRef = useRef(0);
  useLayoutEffect(() => {
    if (
      siteLogout ||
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
    siteLogout
  ]);
  const finishSiteLogout = useCallback(
    async ({ request, resolve }: SiteLogoutScope) => {
      if (siteLogoutRef.current?.request !== request || authSurfaceLifetimeRef.current.signal.aborted) return;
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
        if (siteLogoutRef.current?.request === request) commitSiteLogout(null);
        resolve();
      }
    },
    [commitSiteLogout, enabledSourcesRef, handoffLinuxDoCookies, notify]
  );
  const { beginAccountSessionClear, setLogoutPending } = status;
  const startSiteLogout = useCallback(
    async (site: SessionSite) => {
      if (siteLogoutRef.current) {
        notify(`正在退出 ${sourceCatalog[siteLogoutRef.current.request.site].label}，请稍候。`);
        return;
      }
      if (readAccountSessionSnapshot(site).logoutPending) {
        const result = await reconcileAccountStatus(site, { foreground: true, yaohuoIdentityOnly: true });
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
      if (
        !snapshot.sourceEnabled ||
        !snapshot.authenticated ||
        snapshot.identityTrust !== 'confirmed' ||
        snapshot.authSurfaceOpen ||
        !user
      ) {
        notify('请先确认当前站点的登录状态。');
        return;
      }
      const owner = authSurfaceLifetimeRef.current.signal;
      const preparation = authSurfacePreparationsRef.current[site];
      const attemptId = `logout-${++siteLogoutSequence.current}`;
      const request = { site, attemptId, submitScript: buildSiteLogoutScript(site, attemptId, user.username) };
      const ownsIdentity = (current: SessionRuntimeSnapshot) =>
        !owner.aborted &&
        siteLogoutRef.current?.request === request &&
        current.identityKey === snapshot.identityKey &&
        current.sessionEpoch === snapshot.sessionEpoch;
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
          commitSiteLogout({ ...scope, phase: 'submitting' });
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
      ensureNetworkProxyReadyForAuth,
      finishSiteLogout,
      notify,
      readAccountSessionSnapshot,
      readLiveNetworkProxyStatus,
      readSessionRuntimeSnapshot,
      setLinuxDoBarrier,
      beginAccountSessionClear,
      reconcileAccountStatus,
      setLogoutPending
    ]
  );
  const onSiteLogoutResult = useCallback(
    (result: Stage2ResultMessage) => {
      const current = siteLogoutRef.current;
      if (
        current?.phase !== 'submitting' ||
        current.request.site !== result.site ||
        current.request.attemptId !== result.attemptId
      )
        return;
      finishDiagnosticTrace(current.trace, result.outcome === 'logout-submit' ? 'success' : 'partial', {
        source: result.site,
        didAttemptWrite: result.writeSent,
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
    try {
      const result = operation.result;
      if (!result.writeSent) {
        await operation.rollBackUnsentLogout();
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
      if (await clearLoggedOutSite(site, () => operation.isCurrent() && ownsClear())) notify('已退出登录。');
    } catch {
      if (operation.isCurrent())
        notify(remotelySignedOut ? '原站已退出，本机登录状态清理未完成。' : '暂时无法确认原站是否已退出。');
    } finally {
      await finishSiteLogout(operation);
    }
  });
  useEffect(() => {
    if (siteLogout?.phase === 'checking') void verifySiteLogout.current(siteLogout);
  }, [siteLogout, verifySiteLogout]);
  const logoutProxyBlocked = Boolean(webViewBlockMessage || readLiveNetworkProxyStatus().blockMessage);
  useEffect(() => {
    const current = siteLogoutRef.current;
    if (current?.phase !== 'submitting') return;
    const disabled = !enabledSessionSourceSet.has(current.request.site);
    if (disabled || logoutProxyBlocked) {
      finishDiagnosticTrace(current.trace, 'stale', {
        source: current.request.site,
        reason: disabled ? 'source_disabled' : 'stale'
      });
      void finishSiteLogout(current);
    }
  }, [enabledSessionSourceSet, finishSiteLogout, logoutProxyBlocked]);
  const handleAccountCenterCommand = useCallback(
    async (command: AccountCenterCommand) => {
      if (command.type === 'check-site') {
        if (siteLogoutRef.current) {
          notify(`正在退出 ${sourceCatalog[siteLogoutRef.current.request.site].label}，请稍候。`);
          return;
        }
        const result = await reconcileAccountStatus(command.site, { foreground: true, yaohuoIdentityOnly: true });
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
        siteLogoutRef.current &&
        (command.type === 'open-login' ||
          command.type === 'open-login-with-fill' ||
          command.type === 'open-linuxdo-verification')
      )
        return;
      if (command.type === 'open-user') {
        await openUser(command.user, command.initialTab);
        return;
      }
      if (command.type === 'refresh' && (!sessionIdentityReady || !status.hydrated)) {
        if (startupRestoreError) retryStartupRestore();
        return;
      }
      await credentials.handleAccountCenterCommand(command);
    },
    [
      credentials,
      notify,
      reconcileAccountStatus,
      openUser,
      retryStartupRestore,
      sessionIdentityReady,
      startSiteLogout,
      startupRestoreError,
      status.hydrated
    ]
  );
  const showYaohuoLogin = useCallback(
    (message = '请先登录妖火。') => {
      if (!canOpenAuthSurface()) return;
      setYaohuoLoginPrompt(message);
      openCustomLoginSurface('yaohuo', false, {
        notice: message ? { tone: 'info', message } : null
      });
      notify(message);
    },
    [canOpenAuthSurface, notify, openCustomLoginSurface]
  );
  useCommitRefValue(credentialFailureHandlerRef, credentials.finishCredentialFillForLoginFailure);
  useCommitRefValue(credentialClearIntentHandlerRef, credentials.clearCredentialLoginIntent);
  const requestNodeSeekVerification = useCallback(
    (message = 'NodeSeek 需要完成 Cloudflare 验证', recovery?: ReadRecovery) => {
      if (!canOpenAuthSurface()) return;
      if (recovery && !requestNodeSeekRecovery(recovery)) return;
      showNodeSeekVerification(message);
    },
    [canOpenAuthSurface, requestNodeSeekRecovery, showNodeSeekVerification]
  );
  const checkNodeSeekLoginAndRetry = useCallback(async () => {
    if (
      loginPanelCheckRef.current ||
      !verificationAppActiveRef.current ||
      !authSurfaceVisible('nodeseek-login') ||
      !enabledSourcesRef.current.includes('nodeseek')
    )
      return false;
    const surface = authSurfaceRegistryRef.current.active['nodeseek-login'];
    if (surface?.phase !== 'open') return false;
    const check: NodeSeekLoginCheck = { source: 'nodeseek', requestId: nodeSeekLoginPanelRequestRef.current };
    publishLoginPanelCheck(check);
    const recovery = beginNodeSeekRecoveryCheck(check);
    const initial = readSessionRuntimeSnapshot('nodeseek');
    const isCurrent = () =>
      ownsLoginPanelCheck(check) &&
      nodeSeekLoginPanelRequestRef.current === check.requestId &&
      verificationAppActiveRef.current &&
      authSurfaceRegistryRef.current.active['nodeseek-login'] === surface &&
      authSurfaceVisible('nodeseek-login') &&
      enabledSourcesRef.current.includes('nodeseek');
    try {
      const accountResult = await account.checkNodeSeekAccount(Boolean(recovery));
      if (!isCurrent() || !ownsNodeSeekRecoveryCheck(check)) return false;
      if (
        accountResult.status === 'changed' ||
        (recovery && readSessionRuntimeSnapshot('nodeseek').identityKey !== initial.identityKey)
      ) {
        changeNodeSeekLoginPanel(false, 'success');
        return false;
      }
      if (accountResult.status !== 'same' && !(recovery && accountResult.status === 'anonymous')) return false;
      if (!recovery) {
        changeNodeSeekLoginPanel(false, 'success');
        return true;
      }
      if (recovery.isCurrent && !recovery.isCurrent()) {
        changeNodeSeekLoginPanel(false, 'success');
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
      if (
        signal.aborted ||
        !isCurrent() ||
        !ownsNodeSeekRecoveryCheck(check) ||
        readSessionRuntimeSnapshot('nodeseek').identityKey !== initial.identityKey ||
        readSessionRuntimeSnapshot('nodeseek').sessionEpoch !== initial.sessionEpoch
      )
        return false;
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
      if (isCurrent() && ownsNodeSeekRecoveryCheck(check)) notify('NodeSeek 原页面恢复失败：' + errorMessage(error));
      return false;
    } finally {
      if (ownsLoginPanelCheck(check)) {
        publishLoginPanelCheck(null);
        settleNodeSeekRecoveryCheck(check);
      }
    }
  }, [
    account,
    beginNodeSeekRecoveryCheck,
    beginNodeSeekRecoveryResume,
    enabledSourcesRef,
    ownsLoginPanelCheck,
    ownsNodeSeekRecoveryCheck,
    publishLoginPanelCheck,
    settleNodeSeekRecoveryCheck,
    authSurfaceVisible,
    changeNodeSeekLoginPanel,
    notify,
    readSessionRuntimeSnapshot,
    session,
    verificationAppActiveRef
  ]);
  const checkYaohuoLoginAndClose = useCallback(async () => {
    if (
      loginPanelCheckRef.current ||
      !verificationAppActiveRef.current ||
      !authSurfaceVisible('yaohuo-login') ||
      !enabledSourcesRef.current.includes('yaohuo')
    )
      return false;
    const check = { source: 'yaohuo' as const, requestId: yaohuoLoginPanelRequestRef.current };
    publishLoginPanelCheck(check);
    try {
      const confirmed = await account.checkYaohuoCookie();
      if (
        !confirmed ||
        !ownsLoginPanelCheck(check) ||
        yaohuoLoginPanelRequestRef.current !== check.requestId ||
        !verificationAppActiveRef.current ||
        !authSurfaceVisible('yaohuo-login') ||
        !enabledSourcesRef.current.includes('yaohuo')
      )
        return false;
      closeYaohuoLoginPanel('success');
      return true;
    } finally {
      if (ownsLoginPanelCheck(check)) publishLoginPanelCheck(null);
    }
  }, [
    account,
    authSurfaceVisible,
    closeYaohuoLoginPanel,
    enabledSourcesRef,
    ownsLoginPanelCheck,
    publishLoginPanelCheck,
    verificationAppActiveRef
  ]);
  const closePanels = useCallback(() => {
    closeCustomLogin('navigation-away');
    changeNodeSeekLoginPanel(false, 'navigation-away');
    closeNodeImageAuthPanel('navigation-away');
    closeYaohuoLoginPanel('navigation-away');
    closeLinuxDoPanel(true, 'navigation-away');
    closeLinuxDoCreditPanel('navigation-away');
  }, [
    changeNodeSeekLoginPanel,
    closeCustomLogin,
    closeLinuxDoPanel,
    closeLinuxDoCreditPanel,
    closeNodeImageAuthPanel,
    closeYaohuoLoginPanel
  ]);
  const closeTopmostSurface = useCallback(() => {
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
  }, [closeAuthSurface, closeLinuxDoPanel, linuxDoPanelVisible, recoveryPanel.phase]);

  const reconcileWritableSession = useCallback((source: SessionSite) => reconcileAccountStatusRef.current(source), []);
  const ensureWritableSession = useCallback(
    async (source: SessionSite) => {
      const surfaces = Object.values(authSurfaceRegistryRef.current.active).filter(
        (surface) => surface?.source === source
      );
      if (surfaces.length && surfaces.every((surface) => surface.phase === 'reconciling')) {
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
      const overviewKey = forumQueryKeys.accountData({
        source: 'nodeseek',
        kind: 'overview',
        userId,
        sessionEpoch: ticket.sessionEpoch,
        readPlanScope
      });
      if (current !== undefined)
        appQueryClient.setQueryData<NodeSeekAccountOverview>(overviewKey, (previous) =>
          previous ? { ...previous, coin: current } : previous
        );
      void appQueryClient.invalidateQueries({ queryKey: overviewKey, exact: true });
      void appQueryClient.invalidateQueries({
        queryKey: forumQueryKeys.accountData({
          source: 'nodeseek',
          kind: 'credits',
          userId,
          sessionEpoch: ticket.sessionEpoch,
          readPlanScope
        }),
        exact: true
      });
    },
    [isWritableSessionTicketCurrent, readGateway]
  );
  const nodeSeekSnapshot = readSessionRuntimeSnapshot('nodeseek');
  const currentSessionTicket: WritableSessionTicket | null =
    nodeSeekSnapshot.authenticated &&
    nodeSeekSnapshot.identityTrust === 'confirmed' &&
    !nodeSeekSnapshot.authSurfaceOpen &&
    nodeSeekSnapshot.sourceEnabled !== false
      ? { source: 'nodeseek', identityKey: nodeSeekSnapshot.identityKey, sessionEpoch: nodeSeekSnapshot.sessionEpoch }
      : null;
  const nodeSeekCheckIn = useNodeSeekCheckInController({
    currentSessionTicket,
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
      const snapshot = readSessionRuntimeSnapshot('nodeseek');
      if (
        !snapshot.authenticated ||
        snapshot.identityTrust !== 'confirmed' ||
        snapshot.authSurfaceOpen ||
        snapshot.sourceEnabled === false
      )
        return;
      observeNodeSeekBoard(board, {
        source: 'nodeseek',
        identityKey: snapshot.identityKey,
        sessionEpoch: snapshot.sessionEpoch
      });
    },
    [observeNodeSeekBoard, readSessionRuntimeSnapshot]
  );
  const hostElement = createElement(AccountHosts, {
    account,
    blockedMessage: webViewBlockMessage,
    authSurfaceBlockMessages: Object.fromEntries(
      sessionSources.map((source) => [source, authSurfaceBlockMessage(source)])
    ),
    credentials,
    customLogin,
    logout:
      siteLogout?.phase === 'submitting' && !logoutProxyBlocked
        ? {
            request: siteLogout.request,
            onResult: onSiteLogoutResult,
            canSubmit: () => siteLogout.isCurrent() && !readLiveNetworkProxyStatus().blockMessage
          }
        : undefined,
    loginNavigation,
    linuxDoCredit,
    nodeImage,
    session,
    status,
    verification,
    view: {
      checking: checking || loginPanelCheck !== null,
      checkNodeSeekLoginAndRetry,
      checkYaohuoLoginAndClose,
      hasPendingNodeSeekRecovery,
      changeNodeSeekLoginPanel,
      changeYaohuoLoginPanel,
      handleLinuxDoBrowserFetchMessage,
      handleNodeSeekBrowserFetchMessage,
      linuxDoBrowserWebViewRef,
      linuxDoWebViewError,
      linuxDoWebViewKey,
      linuxDoWebViewRef,
      linuxDoWebViewUserAgent,
      loadingLinuxDoPage,
      loadingLoginPage,
      loadingYaohuoLoginPage,
      mountLinuxDoWebView,
      nodeSeekBrowserWebViewRef,
      nodeSeekWebViewUserAgent,
      setLoadingLoginPage,
      setLoadingYaohuoLoginPage,
      showLinuxDoPanel: linuxDoPanelOpen,
      recoveryPanel,
      inlineRecovery,
      showLoginPanel,
      showYaohuoLoginPanel,
      webViewRef,
      yaohuoLoginPrompt,
      yaohuoWebViewRef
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
        linuxdo: linuxDoPanelVisible || showLinuxDoCreditPanel,
        linuxdoCredit: showLinuxDoCreditPanel,
        nodeseek: showLoginPanel,
        yaohuo: showYaohuoLoginPanel
      }
    }
  };
}
