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
import { CancelledError, isCancelledError } from '@tanstack/react-query';
import type { WebView } from 'react-native-webview';
import { type Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus, NetworkReads } from '@/platform/network/useNetworkProxyRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import { createReadGateway } from '@/sources/readGateway';
import { type ScopedSiteSessionEvent, type SessionSite } from '@/domain/session/siteSessionState';
import { sessionSources, sourceCatalog, sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import {
  accountSurfaceSource,
  trackAuthReconciliation,
  closeAccountNavigationSurfaces,
  closeDisabledSourceSurfaces,
  closeOtherAuthSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  finishAuthSurface,
  hasOpenAuthDocument,
  isAuthSurfaceVisible,
  needsAccountHandoff,
  pendingAuthHandoff,
  prepareLinuxDoSurfaceOpen,
  promoteUnresolvedReconciliations,
  showAuthSurface,
  takeLinuxDoCompanionHandoffs,
  type AccountSurface,
  type AuthSurface,
  type AuthSurfaceCloseReason,
  type AuthSurfaceHandoff,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult, CredentialSite, LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest, ReadRecovery } from '@/platform/query/readRecovery';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { NodeSeekAccountOverview } from '@/domain/forum/accountData';
import { isSameSessionScope } from '@/domain/session/writableSessionGate';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useAccountStatusController } from './useAccountStatusController';
import { useLocalIdentityRestore } from './useLocalIdentityRestore';
import { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import { useLinuxDoPacketAuthorization } from './useLinuxDoPacketAuthorization';
import { useLinuxDoLevel } from './useLinuxDoLevel';
import { useLoginClearCommands } from './useLoginClearCommands';
import { useNodeSeekLoginPanel } from './useNodeSeekLoginPanel';
import { useAccountCredentialController } from './useAccountCredentialController';
import { useCustomLoginController, type DiscourseAuthRedirectInput } from './useCustomLoginController';
import type { LoginWebViewFailureReason } from './credentialDiagnostics';
import { useNodeImageAuthController } from './useNodeImageAuthController';
import { invalidateLinuxDoCreditQueries, useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import { useStoreAccess } from './useStoreAccess';
import { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';
import { useSessionController } from './useSessionController';
import { useLinuxDoReadingRuntime } from './useLinuxDoReadingRuntime';
import { useVerificationController, type LinuxDoRecoveryPanel } from './useVerificationController';
import { useAccountVerification } from './useAccountVerification';
import { beginVerificationDocument } from './verificationDocument';
import type { AccountRuntime } from './accountCapabilities';
import { AccountHosts, type AccountHostsProps } from './AccountHosts';
import { readAccountSessionSnapshot } from './accountSessionSnapshot';
import { useAccountSessionAccess } from './useAccountSessionAccess';
import { useAccountSessionRequests } from './useAccountSessionRequests';
import { useNodeSeekAttendance } from './useNodeSeekAttendance';
import { useAccountReconciliation, unknownReconcileResult } from './useAccountReconciliation';
import { useAccountCenterCommands } from './useAccountCenterCommands';
import { useSiteLogout } from './useSiteLogout';
import { useAuthSurfacePreparation } from './useAuthSurfacePreparation';
import { useLinuxDoCookieBarrier } from './useLinuxDoCookieBarrier';

type LinuxDoRecoveryRoute = { key: string; tab: boolean; reading: boolean };
type LinuxDoRecoveryNavigation = {
  getPublishedRoute: () => LinuxDoRecoveryRoute | undefined;
  getRoute: () => LinuxDoRecoveryRoute | undefined;
  hasRoute: (key: string) => boolean;
  subscribe: (listener: () => void) => () => void;
  tabBarHeight?: number;
};

export function useAccountRuntime({
  appActive,
  beforeRequest,
  discourseAuthRedirect,
  visibleContentSources,
  fetcher,
  initialAuthDeepLinkSettled,
  isAccountCenterFocused,
  loginNavigation,
  notify,
  nodeSeekRecoveryThreshold,
  onInitialAuthDeepLinkSettled,
  openBrowserUrl,
  openUser,
  encryptedDns,
  proxyEnabled,
  readCurrentNetworkProxyStatus,
  networkReads,
  readerDataLoaded,
  recoveryNavigation,
  hasCommittedSourceSettings,
  moreSectionActive,
  webViewBlockMessage
}: {
  appActive: boolean;
  beforeRequest: () => Promise<void>;
  hasCommittedSourceSettings: boolean;
  discourseAuthRedirect: DiscourseAuthRedirectInput | null;
  visibleContentSources: readonly Source[];
  fetcher: Fetcher;
  initialAuthDeepLinkSettled: boolean;
  isAccountCenterFocused: () => boolean;
  loginNavigation: AccountHostsProps['loginNavigation'];
  notify: (message: string) => void;
  nodeSeekRecoveryThreshold: number;
  onInitialAuthDeepLinkSettled: () => void;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  openUser: (
    user: Extract<AccountCenterCommand, { type: 'open-user' }>['user'],
    initialTab?: Extract<AccountCenterCommand, { type: 'open-user' }>['initialTab']
  ) => Promise<unknown>;
  encryptedDns?: boolean;
  proxyEnabled: boolean;
  readCurrentNetworkProxyStatus: () => CurrentNetworkProxyStatus;
  networkReads?: NetworkReads;
  readerDataLoaded: boolean;
  recoveryNavigation: LinuxDoRecoveryNavigation;
  moreSectionActive: boolean;
  webViewBlockMessage: string;
}): AccountRuntime {
  const enabledSourceMembershipKey = sourcesInCatalogOrder(visibleContentSources).join(',');
  const enabledSessionSources = useMemo(() => {
    const sources = enabledSourceMembershipKey.split(',');
    return sessionSources.filter((source) => sources.includes(source));
  }, [enabledSourceMembershipKey]);
  const enabledSourcesRef = useCommittedRef(visibleContentSources);
  const getVisibleContentSources = useCallback(() => enabledSourcesRef.current, [enabledSourcesRef]);
  const webViewRef = useRef<WebView>(null);
  const yaohuoDocumentRef = useRef<WebView>(null);
  const linuxDoWebViewRef = useRef<WebView>(null);
  const nodeSeekBrowserWebViewRef = useRef<WebView>(null);
  const linuxDoBrowserWebViewRef = useRef<WebView>(null);
  const verificationAppActiveRef = useCommittedRef(appActive);
  const linuxDoWebViewSessionRef = useRef(0);
  const linuxDoWebViewMountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const getActiveLogin = useLatestCallback(readActiveLogin);
  const onInitialAuthDeepLinkSettledRef = useCommittedRef(onInitialAuthDeepLinkSettled);
  const readLiveNetworkProxyStatus = useLatestCallback(readCurrentNetworkProxyStatus);
  const ensureNetworkProxyReadyForAuth = useLatestCallback(beforeRequest);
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
  } = useLocalIdentityRestore({ ready: readerDataLoaded, enabledSources: enabledSessionSources, notify });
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
  // These callbacks connect controllers that call one another after commit.
  // Each handler is defined alongside the controller that owns the operation.
  const handleCredentialLoginWebViewFailure = useLatestCallback(finishFailedCredentialFill);
  const clearCredentialLoginIntent = useLatestCallback(clearPendingCredentialFill);
  const forumSessionEpochsRef = useRef<ForumSessionEpochs>(initialForumSessionEpochs);
  const authSurfaceRegistryRef = useRef<ReturnType<typeof createAuthSurfaceRegistry>>(null);
  initializeRef(authSurfaceRegistryRef, createAuthSurfaceRegistry);
  const authSurfaceLifetimeRef = useRef<AbortController>(null);
  initializeRef(authSurfaceLifetimeRef, () => new AbortController());
  const {
    isLoggingOut,
    isLoggingOutForRender,
    cancelLogoutWaiters,
    notifyIfLoggingOut,
    startSiteLogout,
    logoutProxyBlocked,
    logouts
  } = useSiteLogout({ enabledSessionSources, readLiveNetworkProxyStatus, webViewBlockMessage, notify });
  const linuxDoLogout = isLoggingOutForRender('linuxdo');
  const isSiteRestoreFailed = useCallback(
    (source: SessionSite) => readAccountSessionSnapshot(source).restoreFailed || isSourceIdentityFailed(source),
    [isSourceIdentityFailed]
  );
  const authSurfaceBlockReason = useCallback(
    (source: SessionSite) => {
      if (isLoggingOut(source)) return `正在退出 ${sourceCatalog[source].label}，请稍候。`;
      if (authSurfaceRegistryRef.current.active['site-verification']) return '网站验证尚未结束，请稍后重试。';
      if (isSiteRestoreFailed(source)) return `${sourceCatalog[source].label} 本地账号读取失败，请到账号中心重试读取。`;
      return null;
    },
    [isSiteRestoreFailed, isLoggingOut]
  );
  const canOpenAuthSurface = useCallback(
    (source: SessionSite) => !authSurfaceBlockReason(source),
    [authSurfaceBlockReason]
  );
  const [authSurfaceRevision, refreshAuthSurfaces] = useState(0);
  const bumpAuthSurfaces = useCallback(() => refreshAuthSurfaces((revision) => revision + 1), []);
  const visibleAuthSurface = authSurfaceRegistryRef.current.visible;
  const showLoginPanel = visibleAuthSurface === 'nodeseek-login';
  const showYaohuoLoginPanel = visibleAuthSurface === 'yaohuo-login';
  const showLinuxDoPanel = visibleAuthSurface === 'linuxdo-login';
  const linuxDoPanelOpen = showLinuxDoPanel || recoveryPanel.phase !== 'idle';
  const getPublishedRecoveryRoute = recoveryNavigation.getPublishedRoute;
  const recoveryRoute = useSyncExternalStore(recoveryNavigation.subscribe, () => {
    const route = getPublishedRecoveryRoute();
    return recoveryPanel.routeKey || route?.reading ? route : undefined;
  });
  const tabBarHeight = recoveryNavigation.tabBarHeight;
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
    check: checkNodeSeekRecovery,
    resumeScope: nodeSeekRecoveryResumeScope,
    interrupt: interruptNodeSeekCheck,
    clear: clearNodeSeekRecovery
  } = useNodeSeekRecoveryIntent();
  const beginAccountIdentityCheck = useLatestCallback(startIdentityCheck);
  const handleSiteSessionEvent = useLatestCallback(applySessionEvent);
  const sessionScope = {
    getVisibleContentSources,
    enabledSessionSources,
    isLoggingOut,
    registry: authSurfaceRegistryRef.current,
    isSourceIdentityReady,
    forumSessionEpochsRef
  };
  const {
    readSessionRuntimeSnapshot,
    sessionForRender,
    readForegroundSessionSnapshot,
    notificationSessionMatches,
    getLinuxDoRecoveryScope
  } = useAccountSessionAccess({
    scope: sessionScope,
    verificationAppActiveRef,
    nodeSeekRecoveryResumeScope
  });
  const preparation = useAuthSurfacePreparation({
    getUserAgent,
    commitUserAgent,
    getVisibleContentSources,
    forumSessionEpochsRef,
    registry: authSurfaceRegistryRef.current,
    authSurfaceLifetimeRef,
    bumpAuthSurfaces,
    clearCredentialLoginIntent,
    notifyRef,
    linuxDoCookies,
    cancelLogoutWaiters,
    readSessionRuntimeSnapshot,
    beginAccountIdentityCheck
  });
  const {
    refreshAnonymousUserAgent,
    prepareAnonymousBrowser,
    getWebViewPreparation,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    releaseAuthSurfaceTickets,
    showUnresolvedHandoff
  } = preparation;
  const session = useSessionController({
    refreshAnonymousUserAgent,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    defaultFetcher: fetcher,
    networkReads,
    forumSessionEpochsRef,
    linuxDoBrowserWebViewRef,
    nodeSeekBrowserWebViewRef,
    nodeSeekRecoveryThreshold,
    notify,
    onSiteSessionEvent: handleSiteSessionEvent
  });
  const { commitAccountStatusChange, cancelLinuxDoBrowserHandoff, clearManagedLoginState } = session;
  const linuxDoSourceEnabled = enabledSessionSources.includes('linuxdo');
  const cookieBarrier = useLinuxDoCookieBarrier({
    linuxDoSourceEnabled,
    hasCommittedSourceSettings,
    releaseDocuments: releaseLinuxDoDocuments,
    registry: authSurfaceRegistryRef.current,
    authSurfaceLifetimeRef,
    getVisibleContentSources,
    linuxDoCookies,
    isLoggingOut,
    notifyRef,
    cancelLinuxDoBrowserHandoff
  });
  const {
    hasOpenLinuxDoSurface,
    setLinuxDoBarrier,
    notifyLinuxDoHandoffError,
    handoffLinuxDoCookies,
    prepareLinuxDoCookieResponseBarrier
  } = cookieBarrier;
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
  const accountActivity = (source: SessionSite) => {
    if (isSourceIdentityRetrying(source)) return 'restore-retrying';
    if (isSourceIdentityFailed(source)) return 'restore-failed';
    if (isLoggingOutForRender(source)) return 'logout';
    if (needsAccountHandoff(authSurfaceRegistryRef.current, source)) return 'handoff';
  };
  const status = useAccountStatusController({
    accountActivity,
    isSessionTransitionPending: (source) => readSessionRuntimeSnapshot(source).sessionTransitionPending,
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
  function startIdentityCheck(source: SessionSite, generation: number): void {
    status.beginAccountIdentityCheck(source, generation);
  }
  function applySessionEvent(event: ScopedSiteSessionEvent) {
    return status.applyAccountSessionEvent(event);
  }
  const startupRestoreError = sessionRestoreError || (status.restoreFailed ? '本机账号记录读取失败，请重试' : '');
  const { retryStoredAccounts, retryStoredSite } = status;
  const retryStartupRestore = useCallback(() => {
    retrySessionRestore();
    retryStoredAccounts();
  }, [retrySessionRestore, retryStoredAccounts]);
  const {
    reconcileAccountStatus,
    reconcileForRead,
    reconcileAuthSurfaceAccountStatus,
    reconcileCustomLogin,
    probeAfterLogout
  } = useAccountReconciliation({
    scope: sessionScope,
    session,
    status,
    preparation,
    cookieBarrier,
    getActiveLogin,
    linuxDoCookies,
    authSurfaceLifetimeRef,
    awaitLoginUnmount,
    initialAuthDeepLinkSettled,
    appActive,
    authSurfaceRevision
  });
  const finishAuthSurfaceTicket = useLatestCallback(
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
      const ticket = finishAuthSurface(authSurfaceRegistryRef.current, surface, reason, {
        handoffOwner: options?.handoffOwner
      });
      if (!ticket && !wasVisible) return null;
      bumpAuthSurfaces();
      if (!ticket?.shouldReconcile) {
        if (surface !== 'site-verification' && accountSurfaceSource(surface) === 'linuxdo')
          void handoffLinuxDoCookies(options?.parentTraceId).catch(notifyLinuxDoHandoffError);
        return null;
      }
      const reconciliation = reconcileAccountStatus(ticket.source, {
        afterClose: ticket,
        surfaceGeneration: ticket.generation,
        ...(options?.recheckPrevious && { previousLinuxDoAccount: ticket.identityKey }),
        untouchedLogin: options?.untouchedLogin
      }).catch((error): AccountReconcileResult =>
        isCancelledError(error) ? { status: 'stale' } : unknownReconcileResult(ticket.source, error)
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
    }
  );
  const {
    handleSessionExpired,
    requestAccountRecheck,
    pendingLinuxDoReadRecheck,
    linuxDoReadingSnapshot,
    linuxDoReadingExpired,
    ensureWritableSession,
    isWritableSessionTicketCurrent
  } = useAccountSessionRequests({
    readSessionRuntimeSnapshot,
    reconcileAccountStatus,
    registry: authSurfaceRegistryRef.current,
    notify,
    handleSiteSessionEvent
  });
  const requestReadingVerification = useLatestCallback(promptReadingVerification);
  const reading = useLinuxDoReadingRuntime({
    appActive,
    verificationVisible: linuxDoPanelOpen,
    fetcher: session.forumFetchWithWebViewFallback,
    snapshot: linuxDoReadingSnapshot,
    userAgent: getLinuxDoUserAgent,
    onSessionExpired: linuxDoReadingExpired,
    requestAccountRecheck,
    requestVerification: requestReadingVerification
  });
  const readGateway = useMemo(
    () =>
      createReadGateway({
        reading,
        anonymousFetcher: fetcher,
        beforeRequest,
        fetcher: session.forumFetchWithWebViewFallback,
        getVisibleContentSources,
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
      getVisibleContentSources,
      getLinuxDoUserAgent,
      getNodeSeekUserAgent,
      handleSessionExpired,
      requestAccountRecheck,
      pendingLinuxDoReadRecheck,
      readForegroundSessionSnapshot
    ]
  );

  const beginNodeImageSurface = useCallback(() => beginAuthSurfaceTicket('nodeimage-auth'), [beginAuthSurfaceTicket]);
  const finishNodeImageSurface = useCallback(
    (reason: AuthSurfaceCloseReason) => finishAuthSurfaceTicket('nodeimage-auth', reason),
    [finishAuthSurfaceTicket]
  );
  const closeCustomLoginForSurface = useLatestCallback(closeMatchingLogin);
  const closeAuthSurface = useLatestCallback(dispatchSurfaceClose);
  const prepareAuthSurfaceOpen = useLatestCallback((openingSurface: AccountSurface): boolean => {
    if (!canOpenAuthSurface(accountSurfaceSource(openingSurface))) return false;
    const handoff =
      openingSurface === 'linuxdo-login'
        ? { handoffOwner: prepareLinuxDoSurfaceOpen(authSurfaceRegistryRef.current) }
        : undefined;
    closeOtherAuthSurfaces(openingSurface, closeAuthSurface, handoff);
    return true;
  });
  const prepareNodeImageSurface = useCallback(() => prepareAuthSurfaceOpen('nodeimage-auth'), [prepareAuthSurfaceOpen]);
  const readNodeImageRuntime = useCallback(() => readSessionRuntimeSnapshot('nodeseek'), [readSessionRuntimeSnapshot]);
  const reconcileNodeImageAccount = useCallback(
    (surfaceGeneration: number) => reconcileAccountStatus('nodeseek', { surfaceGeneration, publishAnonymous: false }),
    [reconcileAccountStatus]
  );
  const nodeImage = useNodeImageAuthController({
    access: sessionForRender('nodeseek'),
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
      closeCustomLoginForSurface('yaohuo-login', reason);
    },
    [closeCustomLoginForSurface]
  );
  const changeNodeSeekLoginPanel = useLatestCallback(
    (visible: boolean, closeReason: AuthSurfaceCloseReason = 'close-button') => {
      if (visible && (!canOpenAuthSurface('nodeseek') || !enabledSessionSources.includes('nodeseek'))) return;
      if (visible && getActiveLogin() === 'nodeseek') {
        closeCustomLoginForSurface('nodeseek-login', 'switch-surface');
      }
      const wasVisible = authSurfaceVisible('nodeseek-login');
      if (visible === wasVisible) return;
      if (visible && !prepareAuthSurfaceOpen('nodeseek-login')) return;
      if (visible) {
        beginAuthSurfaceTicket('nodeseek-login');
      } else {
        clearNodeSeekRecovery(closeReason !== 'success');
        clearCredentialLoginIntent('nodeseek');
      }
      webViewRef.current?.stopLoading();
      setLoadingLoginPage(visible);
      if (!visible) finishAuthSurfaceTicket('nodeseek-login', closeReason);
    }
  );
  const isLinuxDoPanelVisible = useCallback(
    () => authSurfaceVisible('linuxdo-login') && getActiveLogin() !== 'linuxdo',
    [authSurfaceVisible, getActiveLogin]
  );
  const getLinuxDoSurfaceGeneration = useCallback(() => {
    const ticket = authSurfaceRegistryRef.current.active['linuxdo-login'];
    return ticket?.phase === 'open' ? ticket.generation : undefined;
  }, []);
  const handleLinuxDoSurfaceOpened = useCallback(
    ({ accountBarrier }: { accountBarrier: boolean }) => {
      if (accountBarrier) {
        beginAuthSurfaceTicket('linuxdo-login');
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
        !readSessionRuntimeSnapshot('linuxdo').sessionTransitionPending
    );
  }, [
    isLinuxDoPanelVisible,
    linuxDoCookies,
    prepareAnonymousBrowser,
    prepareLinuxDoCookieResponseBarrier,
    readSessionRuntimeSnapshot
  ]);
  const handleCustomLoginLinuxDoMountChange = useCallback(
    (mounted: boolean) => linuxDoCookies.observeMount('custom-login', mounted),
    [linuxDoCookies]
  );
  const { beginLinuxDoPacketAuthorization, closeLinuxDoPacket } = useLinuxDoPacketAuthorization({
    readSessionRuntimeSnapshot,
    prepareAuthSurfaceOpen,
    beginAuthSurfaceTicket,
    finishAuthSurfaceTicket,
    prepareLinuxDoCookieResponseBarrier,
    linuxDoCookies
  });
  const beginLinuxDoCreditSurface = useCallback(
    (mode: 'manual' | 'silent') => beginAuthSurfaceTicket('linuxdo-credit', mode === 'manual'),
    [beginAuthSurfaceTicket]
  );
  const canStartLinuxDoCreditSilent = useCallback(
    () => canOpenAuthSurface('linuxdo') && authSurfaceRegistryRef.current.visible === null,
    [canOpenAuthSurface]
  );
  const prepareLinuxDoCreditSurface = useCallback(
    () => prepareAuthSurfaceOpen('linuxdo-credit'),
    [prepareAuthSurfaceOpen]
  );
  const readLinuxDoCreditRuntime = useCallback(
    () => readSessionRuntimeSnapshot('linuxdo'),
    [readSessionRuntimeSnapshot]
  );
  const finishLoginSurfaceTicket = useLatestCallback(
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
        beginAccountIdentityCheck('linuxdo', ++registry.generation);
        handleSiteSessionEvent({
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
          const result = await reconcileAccountStatus('linuxdo', {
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
    }
  );
  const getRecoveryRoute = recoveryNavigation.getRoute;
  const hasRecoveryRoute = recoveryNavigation.hasRoute;
  const isRecoveryRouteFocused = useCallback((key: string) => getRecoveryRoute()?.key === key, [getRecoveryRoute]);
  // Route callbacks may arrive together, before React has painted the first verification.
  const activeVerification = useLatestCallback(() => {
    if (getActiveLogin()) return null;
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
      !getActiveLogin() &&
      activeVerification() !== 'nodeseek' &&
      canOpenAuthSurface('linuxdo') &&
      verificationAppActiveRef.current &&
      enabledSourcesRef.current.includes('linuxdo'),
    changeNodeSeekLoginPanel,
    closeYaohuoLoginPanel,
    commitLinuxDoWebViewUserAgent,
    linuxDoWebViewMountTimerRef,
    linuxDoWebViewRef,
    linuxDoWebViewSessionRef,
    isLinuxDoSurfaceVisible: isLinuxDoPanelVisible,
    isRecoveryRouteFocused,
    notify,
    onQueuedLinuxDoLoginCanceled: () => clearCredentialLoginIntent('linuxdo'),
    onBeforeLinuxDoSurfaceOpened: () => {
      if (getActiveLogin() === 'linuxdo') {
        closeCustomLoginForSurface('linuxdo-login', 'switch-surface');
      }
      prepareAuthSurfaceOpen('linuxdo-login');
    },
    onLoginWebViewFailure: handleCredentialLoginWebViewFailure,
    onLinuxDoSurfaceClosed: ({ reason, parentTraceId, handoff, recheckPrevious }) => {
      if (!handoff) clearCredentialLoginIntent('linuxdo');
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
    setLinuxDoWebViewError,
    setLinuxDoWebViewKey,
    setLoadingLinuxDoPage,
    setMountLinuxDoWebView,
    updateLinuxDoSession: session.updateLinuxDoSession,
    updateNodeSeekSession: session.updateNodeSeekSession
  });
  const changeLinuxDoPanelRef = useCommittedRef(verification.changeLinuxDoPanel);
  const moreSectionActiveRef = useCommittedRef(moreSectionActive);
  const finishLinuxDoCreditSurface = useCallback(
    (reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => {
      const registry = authSurfaceRegistryRef.current;
      const owner = authSurfaceLifetimeRef.current.signal;
      const routeKey = getRecoveryRoute()?.key;
      const manualSuccess = reason === 'success' && isAuthSurfaceVisible(registry, 'linuxdo-credit');
      return (
        finishAuthSurfaceTicket('linuxdo-credit', reason, {
          ...handoff,
          onVerificationRequired: (ticket) => {
            const current = readLinuxDoCreditRuntime();
            if (
              !manualSuccess ||
              owner.aborted ||
              !moreSectionActiveRef.current ||
              routeKey !== getRecoveryRoute()?.key ||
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
      moreSectionActiveRef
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
    screenActive: moreSectionActive,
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
      if (authSurfaceRegistryRef.current.visible || !prepareAuthSurfaceOpen('linuxdo-store')) return null;
      return beginAuthSurfaceTicket('linuxdo-store');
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
      const route = request ? getRecoveryRoute() : undefined;
      const publishedKey = getPublishedRecoveryRoute()?.key;
      // During a navigation commit the previous page may still own its read callback.
      if (route && publishedKey && publishedKey !== route.key) return Promise.resolve(false);
      return openLinuxDoVerification(message, request, route && !isAccountCenterFocused() ? route.key : undefined);
    },
    [getPublishedRecoveryRoute, getRecoveryRoute, isAccountCenterFocused, openLinuxDoVerification]
  );

  const deferredReadingRecovery = useRef<LinuxDoReadingRecovery | null>(null);
  function promptReadingVerification(recovery: LinuxDoReadingRecovery): void {
    if (!recovery.isCurrent()) return;
    if (recovery.isExpired?.()) {
      recovery.cancel();
      return;
    }
    const route = getRecoveryRoute();
    if (getActiveLogin() || activeVerification() === 'nodeseek' || !canOpenAuthSurface('linuxdo') || !route?.reading) {
      deferredReadingRecovery.current = recovery;
      return;
    }
    deferredReadingRecovery.current = null;
    void openLinuxDoVerification('阅读记录同步需要完成 Cloudflare 验证', recovery, route?.key);
  }
  useEffect(() => {
    const pending = deferredReadingRecovery.current;
    if (pending && !linuxDoLogout && appActive && recoveryRoute?.reading) {
      deferredReadingRecovery.current = null;
      requestReadingVerification(pending);
    }
  }, [
    appActive,
    authSurfaceRevision,
    getRecoveryRoute,
    recoveryRoute,
    requestReadingVerification,
    activeVerification,
    canOpenAuthSurface,
    openLinuxDoVerification,
    linuxDoLogout
  ]);

  const tryLinuxDoPostChallengeCheck = verification.tryLinuxDoPostChallengeCheck;
  useEffect(() => {
    if (inlineRecovery?.presented) tryLinuxDoPostChallengeCheck();
  }, [inlineRecovery?.presented, recoveryPanel.routeKey, tryLinuxDoPostChallengeCheck]);
  const closeLinuxDoPanel = verification.closeLinuxDoPanel;
  useEffect(() => {
    const origin = recoveryPanel.routeKey;
    if (origin && recoveryRoute?.key !== origin && hasRecoveryRoute(origin) === false)
      closeLinuxDoPanel(true, 'navigation-away');
  }, [closeLinuxDoPanel, hasRecoveryRoute, recoveryPanel.routeKey, recoveryRoute]);
  const showNodeSeekVerification = verification.showNodeSeekVerification;
  const cancelLinuxDoCheckForInactiveApp = verification.cancelLinuxDoCheckForInactiveApp;
  useEffect(() => {
    if (appActive) return;
    interruptNodeSeekCheck();
    cancelLinuxDoCheckForInactiveApp();
  }, [appActive, interruptNodeSeekCheck, cancelLinuxDoCheckForInactiveApp]);
  const closeNodeImageAuthPanel = nodeImage.panel.close;
  const closeLinuxDoCreditPanel = linuxDoCredit.close;
  const {
    page: verificationPage,
    open: openVerificationPage,
    showConnectVerification,
    showReadVerification,
    cancel: cancelVerificationPage
  } = useAccountVerification(
    (source) => {
      if (
        !verificationAppActiveRef.current ||
        !enabledSourcesRef.current.includes(source) ||
        !canOpenAuthSurface(source) ||
        status.isProbeRunning(source)
      )
        return null;
      return beginVerificationDocument(source, {
        registry: authSurfaceRegistryRef.current,
        readSessionRuntimeSnapshot,
        prepareLinuxDoCookieResponseBarrier,
        linuxDoCookies,
        prepareAnonymousBrowser,
        isLoggingOut,
        handoffLinuxDoCookies,
        onClosed: () => {
          if (!authSurfaceLifetimeRef.current.signal.aborted) bumpAuthSurfaces();
        }
      });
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
  function dispatchSurfaceClose(surface: AuthSurface, reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) {
    // Navigation and source removal also retire the underlying recovery document.
    const retireAll = reason === 'source-disabled' || reason === 'navigation-away';
    switch (surface) {
      case 'site-verification':
        cancelVerificationPage();
        return 'login-panel-closed' as const;
      case 'linuxdo-login':
        if (!closeCustomLoginForSurface(surface, reason) || retireAll) closeLinuxDoPanel(true, reason);
        return 'linuxdo-panel-closed' as const;
      case 'linuxdo-credit':
        closeLinuxDoCreditPanel(reason, handoff);
        return 'linuxdo-panel-closed' as const;
      case 'linuxdo-store':
        closeStorePanel(reason, handoff);
        return 'linuxdo-panel-closed' as const;
      case 'linuxdo-packet':
        closeLinuxDoPacket(reason, handoff);
        return 'linuxdo-panel-closed' as const;
      case 'nodeimage-auth':
        closeNodeImageAuthPanel(reason);
        return 'image-auth-panel-closed' as const;
      case 'nodeseek-login':
        if (!closeCustomLoginForSurface(surface, reason) || retireAll) changeNodeSeekLoginPanel(false, reason);
        return 'login-panel-closed' as const;
      case 'yaohuo-login':
        closeYaohuoLoginPanel(reason);
        return 'yaohuo-panel-closed' as const;
      default:
        return surface satisfies never;
    }
  }
  useEffect(() => {
    for (const source of sessionSources) {
      if (source !== 'linuxdo' && !enabledSessionSources.includes(source))
        closeDisabledSourceSurfaces(source, closeAuthSurface);
    }
  }, [closeAuthSurface, enabledSessionSources]);

  function releaseLinuxDoDocuments(registry: ReturnType<typeof createAuthSurfaceRegistry>) {
    const pending = deferredReadingRecovery.current;
    deferredReadingRecovery.current = null;
    pending?.cancel();
    closeDisabledSourceSurfaces('linuxdo', closeAuthSurface);
    discardLinuxDoHandoffs(registry);
    if (promoteUnresolvedReconciliations(registry, 'linuxdo')) showUnresolvedHandoff();
  }
  const clearLoginState = async (source: SessionSite, isAttemptCurrent = () => true) => {
    const surface = `${source}-login` as const;
    const preparation = getWebViewPreparation(source);
    if (!isAttemptCurrent() || !preparation || !authSurfaceVisible(surface)) return false;
    const ownsClear = status.beginAccountSessionClear(source);
    const isCurrent = () =>
      isAttemptCurrent() && ownsClear() && getWebViewPreparation(source) === preparation && authSurfaceVisible(surface);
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
  const mountedAccountDocument =
    mountLinuxDoWebView ||
    mountedLinuxDoVerification ||
    (!webViewBlockMessage && !!(linuxDoCredit.panel.document || storePanel));
  useLayoutEffect(() => {
    linuxDoCookies.observeMount('account', mountedAccountDocument);
  }, [linuxDoCookies, mountedAccountDocument]);
  const nodeSeekPanelGeneration = showLoginPanel
    ? authSurfaceRegistryRef.current.active['nodeseek-login']?.generation
    : undefined;
  const { level: linuxDoLevel, resetLinuxDoLevelState } = useLinuxDoLevel({
    isAccountCenterFocused,
    notify,
    linuxDoLevelPlan: resolveForumReadPlan('linuxdo', 'level', linuxDoSourceEnabled, sessionForRender('linuxdo')),
    moreSectionActive,
    showLinuxDoVerification: verification.showLinuxDoVerification,
    showConnectVerification,
    readGateway
  });
  const nodeSeekLogin = useNodeSeekLoginPanel({
    commitNodeSeekWebViewUserAgent,
    nodeSeekPanelGeneration,
    notify,
    onLoginWebViewFailure: handleCredentialLoginWebViewFailure,
    reconcileAccountStatus: reconcileAuthSurfaceAccountStatus
  });
  const loginClear = useLoginClearCommands({
    clearLoginState,
    notify,
    resetLinuxDoLevelState,
    resetLinuxDoWebView: verification.resetLinuxDoWebView,
    webViewRef
  });
  const openCustomLogin = useLatestCallback(openSiteLogin);
  const canPrepareCredentialFill = (site: CredentialSite) =>
    enabledSourcesRef.current.includes(site) && !getWebViewPreparation(site)?.error;
  const credentials = useAccountCredentialController({
    changeLinuxDoPanel: verification.changeLinuxDoPanel,
    changeNodeSeekLoginPanel,
    canPrepareCredentialFill,
    notify,
    openCustomLogin,
    webViewBlockMessage
  });
  function finishFailedCredentialFill(site: CredentialSite, attempt: number, reason: LoginWebViewFailureReason): void {
    credentials.finishCredentialFillForLoginFailure(site, attempt, reason);
  }
  function clearPendingCredentialFill(site: CredentialSite, reason?: 'storage_error'): void {
    credentials.clearCredentialLoginIntent(site, reason);
  }
  const prepareCustomLoginSurfaceOpen = useCallback(
    (surface: AccountSurface) => {
      prepareAuthSurfaceOpen(surface);
      if (surface === 'linuxdo-login') {
        const handOverOpenTicket =
          isLinuxDoPanelVisible() && authSurfaceRegistryRef.current.active['linuxdo-login']?.phase === 'open';
        closeLinuxDoPanel(true, 'switch-surface', { keepTicket: handOverOpenTicket });
      } else if (surface === 'nodeseek-login') {
        if (authSurfaceVisible('nodeseek-login') && getActiveLogin() !== 'nodeseek') {
          changeNodeSeekLoginPanel(false, 'switch-surface');
        }
      }
    },
    [
      authSurfaceVisible,
      changeNodeSeekLoginPanel,
      closeLinuxDoPanel,
      isLinuxDoPanelVisible,
      prepareAuthSurfaceOpen,
      getActiveLogin
    ]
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
    onLinuxDoWebViewMountChange: handleCustomLoginLinuxDoMountChange,
    openBrowserUrl,
    prepareAuthSurfaceOpen: prepareCustomLoginSurfaceOpen,
    prepareLinuxDoCookieResponseBarrier,
    proxyEnabled,
    readAccountSessionSnapshot,
    readCurrentNetworkProxyStatus: readLiveNetworkProxyStatus,
    reconcileAccountStatus: reconcileCustomLogin,
    webViewBlockMessage
  });
  const { handleDiscourseAuthRedirect } = customLogin;
  function readActiveLogin(): SessionSite | null {
    return customLogin.getActiveLogin();
  }
  function openSiteLogin(site: SessionSite, fill: boolean = false, message?: string): boolean {
    return customLogin.openCustomLogin(site, fill, { notice: message ? { tone: 'info', message } : null });
  }
  function closeMatchingLogin(surface: AuthSurface, reason: AuthSurfaceCloseReason): boolean {
    const activeSite = getActiveLogin();
    if (!activeSite || `${activeSite}-login` !== surface) return false;
    customLogin.closeCustomLogin(reason);
    return true;
  }
  const handledAuthRedirectIdRef = useRef(0);
  useLayoutEffect(() => {
    if (
      linuxDoLogout ||
      !hasCommittedSourceSettings ||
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
        onInitialAuthDeepLinkSettledRef.current();
    });
  }, [
    hasCommittedSourceSettings,
    discourseAuthRedirect,
    handleDiscourseAuthRedirect,
    initialAuthDeepLinkSettled,
    onInitialAuthDeepLinkSettledRef,
    linuxDoLogout
  ]);
  const checkSiteAccount = (site: SessionSite) =>
    reconcileAccountStatus(site, { foreground: true, yaohuoIdentityOnly: true });
  const offerAccountVerification = useLatestCallback(
    (
      site: SessionSite,
      purpose: 'account' | 'logout',
      originIsCurrent: (() => boolean) | undefined = isAccountCenterFocused
    ) => {
      const scope = readSessionRuntimeSnapshot(site);
      const preparation = authSurfaceRegistryRef.current.preparations[site];
      const owner = authSurfaceLifetimeRef.current.signal;
      const isCurrent = () => {
        const active = readSessionRuntimeSnapshot(site);
        return (
          !owner.aborted &&
          originIsCurrent?.() !== false &&
          active.sourceEnabled === true &&
          isSameSessionScope(active, scope) &&
          authSurfaceRegistryRef.current.preparations[site] === preparation &&
          !isLoggingOut(site) &&
          authSurfaceRegistryRef.current.visible === null
        );
      };
      return openVerificationPage({
        purpose,
        target: site,
        actionLabel: '验证后核对账号',
        subtitle: purpose === 'logout' ? '验证后只核对账号，退出需再次确认。' : '验证后核对当前账号',
        isCurrent,
        recheck: async () => {
          if (!isCurrent() || !verificationAppActiveRef.current) return;
          const result = await checkSiteAccount(site);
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
    }
  );
  const retrySiteRestore = useCallback(
    async (source: SessionSite) => {
      if (isSourceIdentityFailed(source)) retrySessionRestore(source);
      if (readAccountSessionSnapshot(source).restoreFailed) await retryStoredSite(source);
    },
    [isSourceIdentityFailed, retrySessionRestore, retryStoredSite]
  );
  const handleAccountCenterCommand = useAccountCenterCommands({
    notify,
    credentials,
    openLogin: (site, message) => openCustomLogin(site, false, message),
    openUser,
    getActiveLogin,
    activeVerification,
    authSurfaceBlockReason,
    openVerificationPage,
    checkSiteAccount,
    offerAccountVerification,
    notifyIfLoggingOut,
    isSiteRestoreFailed,
    retrySiteRestore,
    getCheckOrigin: () => {
      const origin = getRecoveryRoute()?.key;
      return origin ? () => isRecoveryRouteFocused(origin) : isAccountCenterFocused;
    },
    logout: (site) =>
      startSiteLogout(site, {
        probeAfterLogout,
        status,
        readSessionRuntimeSnapshot,
        registry: authSurfaceRegistryRef.current,
        owner: authSurfaceLifetimeRef.current.signal,
        ensureNetworkProxyReadyForAuth,
        cancelLinuxDoBrowserHandoff,
        clearManagedLoginState,
        setLinuxDoBarrier,
        handoffLinuxDoCookies,
        getVisibleContentSources,
        checkSiteAccount,
        offerAccountVerification
      }),
    refresh: async (onSiteChecked) => {
      const blocked = sessionSources.filter(
        (source) => enabledSourcesRef.current.includes(source) && isSiteRestoreFailed(source)
      );
      if (blocked.length) {
        retryStoredAccounts();
        await Promise.all(blocked.map(retrySiteRestore));
        return;
      }
      if (!sessionIdentityReady || !status.hydrated) {
        if (startupRestoreError) retryStartupRestore();
        return;
      }
      await status.refreshAccountStatus({
        onSiteChecked,
        reconcile: (site) => reconcileAccountStatus(site, { foreground: true })
      });
    }
  });
  const rejectReadVerification = useLatestCallback((recovery: ReadRecovery) => {
    if (verificationAppActiveRef.current && recovery.explicit && recovery.isCurrent())
      notify('暂时无法打开网站验证，请稍后重试。');
    recovery.cancel?.();
  });
  const showYaohuoLogin = useLatestCallback((message: string = '请先登录妖火。') => {
    void handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo', message, origin: 'route' });
  });
  const requestYaohuoVerification = useLatestCallback((_message: string | undefined, recovery: ReadRecovery) => {
    const accepted = showReadVerification('yaohuo', recovery);
    if (!accepted) rejectReadVerification(recovery);
    return accepted;
  });
  const requestNodeSeekVerification = useCallback(
    (message = 'NodeSeek 需要完成 Cloudflare 验证', recovery?: ReadRecovery) => {
      const allowed =
        (!recovery || (verificationAppActiveRef.current && !getActiveLogin() && activeVerification() !== 'linuxdo')) &&
        canOpenAuthSurface('nodeseek') &&
        enabledSourcesRef.current.includes('nodeseek');
      if (recovery) {
        const result = requestNodeSeekRecovery(recovery, allowed);
        if (result === 'duplicate') return true;
        if (result === 'rejected') {
          rejectReadVerification(recovery);
          return false;
        }
      }
      if (allowed) showNodeSeekVerification(message);
      return allowed;
    },
    [
      activeVerification,
      canOpenAuthSurface,
      enabledSourcesRef,
      rejectReadVerification,
      getActiveLogin,
      requestNodeSeekRecovery,
      verificationAppActiveRef,
      showNodeSeekVerification
    ]
  );
  const checkNodeSeekLoginAndRetry = () =>
    checkNodeSeekRecovery({
      currentSurface: () => {
        if (
          !verificationAppActiveRef.current ||
          !authSurfaceVisible('nodeseek-login') ||
          !enabledSourcesRef.current.includes('nodeseek')
        )
          return null;
        const surface = authSurfaceRegistryRef.current.active['nodeseek-login'];
        return surface?.phase === 'open' && surface.generation === nodeSeekPanelGeneration ? surface : null;
      },
      readSessionRuntimeSnapshot,
      checkNodeSeekAccount: nodeSeekLogin.checkNodeSeekAccount,
      close: (reason) => changeNodeSeekLoginPanel(false, reason),
      requireVerification: (message) => session.updateNodeSeekSession({ type: 'verification-required', message }),
      notify
    });
  const closePanels = useCallback(() => closeAccountNavigationSurfaces(closeAuthSurface), [closeAuthSurface]);
  const closeTopmostSurface = useLatestCallback(() => {
    if (cancelVerificationPage()) return 'login-panel-closed';
    if (recoveryPanel.phase !== 'idle') {
      if (!linuxDoPanelVisible) return null;
      closeLinuxDoPanel(true, 'hardware-back');
      return 'linuxdo-panel-closed';
    }
    const surface = authSurfaceRegistryRef.current.visible;
    if (!surface) return null;
    return closeAuthSurface(surface, 'hardware-back');
  });

  const nodeSeek = useNodeSeekAttendance({
    readGateway,
    readSessionRuntimeSnapshot,
    ensureWritableSession,
    isWritableSessionTicketCurrent,
    fetcher,
    getNodeSeekUserAgent,
    notify,
    handleSessionExpired
  });
  const hostElement = createElement(AccountHosts, {
    encryptedDns,
    nodeSeekLogin,
    loginClear,
    blockedMessage: webViewBlockMessage,
    authSurfaceBlockMessages: Object.fromEntries(
      sessionSources.map((source) => [source, authSurfaceBlockMessage(source)])
    ),
    credentials,
    customLogin,
    verificationPage:
      visibleAuthSurface || recoveryPanel.phase !== 'idle' || logoutProxyBlocked ? undefined : verificationPage,
    logouts,
    loginNavigation,
    linuxDoCredit,
    storePanel,
    nodeImage,
    session,
    status,
    verification,
    view: {
      nodeSeekChecking,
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
      notificationSessionMatches,
      readGateway,
      reconcileAccountStatus: reconcileForRead,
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
      linuxDoLevel,
      nodeSeek,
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
      requestYaohuoVerification,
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
