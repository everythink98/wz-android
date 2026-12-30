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
import type { WebView } from 'react-native-webview';
import { type Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus, NetworkReads } from '@/platform/network/useNetworkProxyRuntime';
import { forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import { createReadGateway } from '@/sources/readGateway';
import type { AccountCheckAction, SessionSite } from '@/domain/session/siteSessionState';
import { sessionSources, sourceCatalog, sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import {
  accountSurfaceSource,
  advanceAuthSurfaceGeneration,
  closeAccountNavigationSurfaces,
  closeDisabledSourceSurfaces,
  closeOtherAuthSurfaces,
  createAuthSurfaceRegistry,
  discardLinuxDoHandoffs,
  isAuthSurfaceVisible,
  needsAccountHandoff,
  openSurfacePreparation,
  pendingAuthHandoff,
  promoteUnresolvedReconciliations,
  showAuthSurface,
  type AccountSurface,
  type AuthSurface,
  type AuthSurfaceCloseReason
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult, CredentialSite, LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest, RequestReadVerification } from '@/forum/readRecovery';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { NodeSeekAccountOverview } from '@/domain/forum/accountData';
import { isSameSessionScope } from '@/domain/session/writableSessionGate';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useAccountOwner, useAccountStatusController } from './useAccountStatusController';
import { useLocalIdentityRestore } from './useLocalIdentityRestore';
import { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import { useLinuxDoPacketAuthorization } from './useLinuxDoPacketAuthorization';
import { useLinuxDoLevel } from './useLinuxDoLevel';
import { useLoginClearCommands } from './useLoginClearCommands';
import { useNodeSeekLoginPanel } from './useNodeSeekLoginPanel';
import { useAccountCredentialController } from './useAccountCredentialController';
import {
  createCustomLoginSession,
  useCustomLoginController,
  type DiscourseAuthRedirectInput
} from './useCustomLoginController';
import { useNodeImageAuthController } from './useNodeImageAuthController';
import { invalidateLinuxDoCreditQueries, useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import { useStoreAccess } from './useStoreAccess';
import { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';
import { useSessionController } from './useSessionController';
import { useLinuxDoReadingRuntime } from './useLinuxDoReadingRuntime';
import { recoveryStatus } from './linuxDoReadRecovery';
import { useLinuxDoOperation } from './linuxDoOperation';
import { useVerificationController } from './useVerificationController';
import { useAccountVerification } from './useAccountVerification';
import { beginVerificationDocument } from './verificationDocument';
import type { AccountRuntime } from './accountCapabilities';
import { AccountHosts, type AccountHostsProps } from './AccountHosts';
import { useQueryClient } from '@tanstack/react-query';
import { useAccountSessionAccess } from './useAccountSessionAccess';
import { useAccountSessionRequests } from './useAccountSessionRequests';
import { useNodeSeekAttendance } from './useNodeSeekAttendance';
import { useAccountReconciliation } from './useAccountReconciliation';
import { useAccountCenterCommands } from './useAccountCenterCommands';
import { useSiteLogout } from './useSiteLogout';
import { useAuthSurfacePreparation } from './useAuthSurfacePreparation';
import { useLinuxDoCookieBarrier } from './useLinuxDoCookieBarrier';

type LinuxDoRecoveryRoute = { key: string; tab: boolean; reading: boolean };
type LinuxDoRecoveryNavigation = {
  // Stable throughout one visit. Returning to the same key publishes a new snapshot.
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
  restoreNetwork,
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
  restoreNetwork?: string | null;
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
  const [login] = useState(createCustomLoginSession);
  const { getActiveLogin } = login;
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
  const client = useQueryClient();
  const { operation, recoveryPanel, browser } = useLinuxDoOperation(client);
  const mountLinuxDoWebView = browser.phase === 'loading' || browser.phase === 'ready';
  const [linuxDoCookies] = useState(createLinuxDoCookieHandoff);
  useEffect(
    () => () => {
      linuxDoCookies.release();
    },
    [linuxDoCookies]
  );
  const forumSessionEpochsRef = useRef<ForumSessionEpochs>(initialForumSessionEpochs);
  const accounts = useAccountOwner(client);
  const {
    readAccountSessionSnapshot,
    beginAccountIdentityCheck,
    applyAccountSessionEvent: handleSiteSessionEvent
  } = accounts.commands;
  const [registry] = useState(createAuthSurfaceRegistry);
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
    [isSourceIdentityFailed, readAccountSessionSnapshot]
  );

  const surfaces = useSyncExternalStore(registry.subscribe, registry.snapshot);
  const visibleAuthSurface = surfaces.visible;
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
    if (!showLoginPanel || surfaces.active['nodeseek-login']?.phase === 'open') releaseLoginUnmountWaiters('nodeseek');
    if (!showYaohuoLoginPanel || surfaces.active['yaohuo-login']?.phase === 'open')
      releaseLoginUnmountWaiters('yaohuo');
  }, [surfaces, releaseLoginUnmountWaiters, showLoginPanel, showYaohuoLoginPanel]);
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
  const authSurfaceVisible = useCallback((surface: AuthSurface) => isAuthSurfaceVisible(registry, surface), [registry]);
  const {
    checking: nodeSeekChecking,
    pending: hasPendingNodeSeekRecovery,
    request: requestNodeSeekRecovery,
    check: checkNodeSeekRecovery,
    resumeScope: nodeSeekRecoveryResumeScope,
    interrupt: interruptNodeSeekCheck,
    clear: clearNodeSeekRecovery
  } = useNodeSeekRecoveryIntent();
  const sessionScope = {
    readAccountSessionSnapshot,
    getVisibleContentSources,
    enabledSessionSources,
    isLoggingOut,
    registry,
    isSourceIdentityReady,
    isSiteReady: accounts.commands.isSiteReady,
    isSiteRestoreFailed,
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
  const canPrepareCredentialFill = (site: CredentialSite) =>
    enabledSourcesRef.current.includes(site) && !openSurfacePreparation(registry, site)?.error;
  const credentials = useAccountCredentialController({ canPrepareCredentialFill, notify, webViewBlockMessage });
  const { clearCredentialLoginIntent, finishCredentialFillForLoginFailure, requestWebViewCredentialFill, cancelFill } =
    credentials;
  const preparation = useAuthSurfacePreparation({
    readAccountSessionSnapshot,
    getUserAgent,
    commitUserAgent,
    getVisibleContentSources,
    forumSessionEpochsRef,
    registry,
    authSurfaceLifetimeRef,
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
    beginAuthSurfaceTicket
  } = preparation;
  const session = useSessionController({
    client,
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
    registry,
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
    // A probe may already identify the user while the login document still owns the handoff.
    if (getActiveLogin() === source || needsAccountHandoff(registry, source)) return 'handoff';
  };
  const status = useAccountStatusController(
    {
      accountActivity,
      appActive,
      restoreNetwork,
      isSessionTransitionPending: (source) => readSessionRuntimeSnapshot(source).sessionTransitionPending,
      isSourceIdentityReady,
      onNodeSeekHomepage: useCallback(
        (overview: NodeSeekAccountOverview) => {
          client.setQueryData(
            forumQueryKeys.nodeSeekHomepage(overview.userId, forumSessionEpochsRef.current.nodeseek),
            overview
          );
        },
        [client]
      ),
      enabledSources: enabledSessionSources,
      enabledSourcesReady: readerDataLoaded,
      initialIdentitiesReady: sessionIdentityReady,
      fetcher: session.forumFetchWithWebViewFallback,
      getLinuxDoUserAgent,
      getNodeSeekUserAgent,
      notify,
      onAccountStatusChanged: handleAccountStatusChanged
    },
    accounts
  );
  const { isSiteReady } = status;
  const authSurfaceBlockReason = useCallback(
    (source: SessionSite) => {
      if (isLoggingOut(source)) return `正在退出 ${sourceCatalog[source].label}，请稍候。`;
      if (registry.active['site-verification']) return '网站验证尚未结束，请稍后重试。';
      if (isSiteRestoreFailed(source)) return `${sourceCatalog[source].label} 本地账号读取失败，请到账号中心重试读取。`;
      if (!isSiteReady(source)) return `${sourceCatalog[source].label} 本地账号正在读取，请稍后重试。`;
      return null;
    },
    [registry, isSiteRestoreFailed, isLoggingOut, isSiteReady]
  );
  const canOpenAuthSurface = useCallback(
    (source: SessionSite) => !authSurfaceBlockReason(source),
    [authSurfaceBlockReason]
  );

  const startupRestoreError = sessionRestoreError || (status.restoreFailed ? '本机账号记录读取失败，请重试' : '');
  const { retryStoredAccounts, retryStoredSite } = status;
  const retryStartupRestore = useCallback(() => {
    retrySessionRestore();
    retryStoredAccounts();
  }, [retrySessionRestore, retryStoredAccounts]);
  const {
    finishAuthSurfaceTicket,
    reconcileAccountStatus,
    reconcileAuthSurfaceAccountStatus,
    reconcileCustomLogin,
    probeAfterLogout
  } = useAccountReconciliation({
    notify,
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
    surfaces
  });
  const checkRestoredAccount = useLatestCallback((site: SessionSite, action: AccountCheckAction = 'initial') => {
    if (status.restoredAccountAction(site) === action)
      return reconcileAccountStatus(site, { initialRestore: action === 'initial' });
  });
  const retrySiteRestore = useCallback(
    async (source: SessionSite) => {
      if (isSourceIdentityFailed(source)) retrySessionRestore(source);
      if (readAccountSessionSnapshot(source).restoreFailed) await retryStoredSite(source);
    },
    [isSourceIdentityFailed, retrySessionRestore, retryStoredSite, readAccountSessionSnapshot]
  );
  const reconcileForRead = useLatestCallback(
    async (site: SessionSite, action?: AccountCheckAction): Promise<AccountReconcileResult> => {
      if (isSiteRestoreFailed(site)) {
        if (action !== 'initial') await retrySiteRestore(site);
        return { status: 'stale' };
      }
      return action ? (checkRestoredAccount(site, action) ?? { status: 'stale' }) : reconcileAccountStatus(site);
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
    registry,
    handleSiteSessionEvent
  });
  const requestReadingVerification = useLatestCallback(promptReadingVerification);
  const reading = useLinuxDoReadingRuntime({
    appActive,
    verificationVisible: linuxDoPanelVisible,
    fetcher: session.forumFetchWithWebViewFallback,
    snapshot: linuxDoReadingSnapshot,
    getReadingOrigin: () => {
      const visit = getPublishedRecoveryRoute();
      const focused = recoveryNavigation.getRoute();
      return visit?.reading && focused?.reading && visit.key === focused.key ? visit : null;
    },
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
        getReadRouteSignal: networkReads?.signal,
        getRestoringFeedSession: accounts.commands.getRestoringFeedSession,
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
      accounts,
      fetcher,
      beforeRequest,
      networkReads,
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
    closeOtherAuthSurfaces(registry, openingSurface, closeAuthSurface);
    return true;
  });
  const prepareNodeImageSurface = useCallback(() => prepareAuthSurfaceOpen('nodeimage-auth'), [prepareAuthSurfaceOpen]);
  const readNodeImageRuntime = useCallback(() => readSessionRuntimeSnapshot('nodeseek'), [readSessionRuntimeSnapshot]);
  const reconcileNodeImageAccount = useCallback(
    (surfaceGeneration: number) => reconcileAccountStatus('nodeseek', { surfaceGeneration, publishAnonymous: false }),
    [reconcileAccountStatus]
  );
  const nodeSeekSession = sessionForRender('nodeseek');
  const nodeImage = useNodeImageAuthController({
    access: nodeSeekSession,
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
    const ticket = registry.active['linuxdo-login'];
    return ticket?.phase === 'open' ? ticket.generation : undefined;
  }, [registry]);
  const handleLinuxDoSurfaceOpened = useCallback(
    ({ accountBarrier }: { accountBarrier: boolean }) => {
      if (accountBarrier) {
        beginAuthSurfaceTicket('linuxdo-login');
        return;
      }
      if (!isAuthSurfaceVisible(registry, 'linuxdo-login')) {
        advanceAuthSurfaceGeneration(registry);
        linuxDoCookies.invalidateBarrier();
      }
      showAuthSurface(registry, 'linuxdo-login');
    },
    [registry, beginAuthSurfaceTicket, linuxDoCookies]
  );
  const prepareLinuxDoVerificationBrowser = useCallback(() => {
    const barrier = prepareLinuxDoCookieResponseBarrier();
    // A dedicated reading challenge owns a WebView session without opening a login ticket.
    const session = operation.key;
    const generation = linuxDoCookies.barrierGeneration;
    return prepareAnonymousBrowser(
      readSessionRuntimeSnapshot('linuxdo'),
      barrier,
      () =>
        operation.key === session &&
        linuxDoCookies.barrierGeneration === generation &&
        isLinuxDoPanelVisible() &&
        !readSessionRuntimeSnapshot('linuxdo').sessionTransitionPending
    );
  }, [
    operation,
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
    () => canOpenAuthSurface('linuxdo') && registry.visible === null,
    [registry, canOpenAuthSurface]
  );
  const prepareLinuxDoCreditSurface = useCallback(
    () => prepareAuthSurfaceOpen('linuxdo-credit'),
    [prepareAuthSurfaceOpen]
  );
  const readLinuxDoCreditRuntime = useCallback(
    () => readSessionRuntimeSnapshot('linuxdo'),
    [readSessionRuntimeSnapshot]
  );
  const getRecoveryRoute = recoveryNavigation.getRoute;
  const hasRecoveryRoute = recoveryNavigation.hasRoute;
  const isRecoveryRouteFocused = useCallback((key: string) => getRecoveryRoute()?.key === key, [getRecoveryRoute]);
  const captureVerificationOrigin = useCallback(() => {
    const visit = getPublishedRecoveryRoute();
    const key = getRecoveryRoute()?.key;
    return () =>
      visit === getPublishedRecoveryRoute() && (key ? isRecoveryRouteFocused(key) : isAccountCenterFocused());
  }, [getPublishedRecoveryRoute, getRecoveryRoute, isAccountCenterFocused, isRecoveryRouteFocused]);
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
    operation,
    getRecoveryScope: getLinuxDoRecoveryScope,
    awaitLinuxDoWebViewUnmount: linuxDoCookies.awaitUnmount,
    awaitLinuxDoCookieHandoff: linuxDoCookies.settled,
    capturePausedVerification: reading.capturePausedVerification,
    handoffLinuxDoCookies,
    canRecheckPreviousAccount: () => {
      const ticket = registry.active['linuxdo-login'];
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
    linuxDoWebViewRef,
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
    onLoginWebViewFailure: finishCredentialFillForLoginFailure,
    onLinuxDoSurfaceClosed: ({ reason, parentTraceId, handoff, recheckPrevious }) => {
      if (!handoff) clearCredentialLoginIntent('linuxdo');
      if (!handoff?.keepTicket)
        finishAuthSurfaceTicket('linuxdo-login', reason, {
          parentTraceId,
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
    updateLinuxDoSession: session.updateLinuxDoSession,
    updateNodeSeekSession: session.updateNodeSeekSession
  });
  const changeLinuxDoPanelRef = useCommittedRef(verification.changeLinuxDoPanel);
  const moreSectionActiveRef = useCommittedRef(moreSectionActive);
  const finishLinuxDoCreditSurface = useCallback(
    (reason: AuthSurfaceCloseReason) => {
      const owner = authSurfaceLifetimeRef.current.signal;
      const originIsCurrent = captureVerificationOrigin();
      const manualSuccess = reason === 'success' && isAuthSurfaceVisible(registry, 'linuxdo-credit');
      return (
        finishAuthSurfaceTicket('linuxdo-credit', reason, {
          onVerificationRequired: (ticket) => {
            const current = readLinuxDoCreditRuntime();
            if (
              !manualSuccess ||
              owner.aborted ||
              !moreSectionActiveRef.current ||
              !originIsCurrent() ||
              registry.visible !== null ||
              registry.generation !== ticket.generation ||
              registry.active['linuxdo-credit']?.generation !== ticket.generation ||
              registry.active['linuxdo-credit'].phase === 'open' ||
              !isSameSessionScope(current, ticket) ||
              !changeLinuxDoPanelRef.current(true, true)
            )
              return false;
            // The account barrier keeps these queries paused until the verified identity is saved.
            invalidateLinuxDoCreditQueries(client, 'none');
            return true;
          }
        }) ?? handoffLinuxDoCookies().then(() => ({ status: 'stale' }) as const)
      );
    },
    [
      registry,
      changeLinuxDoPanelRef,
      client,
      finishAuthSurfaceTicket,
      captureVerificationOrigin,
      handoffLinuxDoCookies,
      readLinuxDoCreditRuntime,
      moreSectionActiveRef
    ]
  );
  const linuxDoCredit = useLinuxDoCreditAuthController({
    client,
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
  const openCredit = linuxDoCredit.open;
  const openLinuxDoCredit = useCallback(
    (originIsFocused?: () => boolean) => {
      const originIsCurrent = captureVerificationOrigin();
      return openCredit(() => originIsCurrent() && originIsFocused?.() !== false);
    },
    [captureVerificationOrigin, openCredit]
  );
  const {
    access: store,
    panel: storePanel,
    close: closeStorePanel
  } = useStoreAccess({
    client,
    appActive,
    fetcher,
    gateway: readGateway,
    currentUser: () => readAccountSessionSnapshot('linuxdo').currentUser,
    runtime: readLinuxDoCreditRuntime,
    pendingHandoff: () => pendingAuthHandoff(registry, 'linuxdo'),
    beginSurface: () => {
      if (registry.visible || !prepareAuthSurfaceOpen('linuxdo-store')) return null;
      return beginAuthSurfaceTicket('linuxdo-store');
    },
    finishSurface: (reason, options) => finishAuthSurfaceTicket('linuxdo-store', reason, options),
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
    if (!pending) return;
    if (!pending.isCurrent()) deferredReadingRecovery.current = null;
    else if (!linuxDoLogout && appActive && recoveryRoute?.reading) {
      deferredReadingRecovery.current = null;
      requestReadingVerification(pending);
    }
  }, [
    appActive,
    surfaces,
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
    if (!origin || recoveryRoute?.key === origin) return;
    // Ordinary page reads can keep their panel on the navigation stack. A
    // timings-only panel expires with the visit that collected those timings.
    if (hasRecoveryRoute(origin) === false || !recoveryStatus(recoveryPanel.results).hasPage)
      closeLinuxDoPanel(true, 'navigation-away');
  }, [closeLinuxDoPanel, hasRecoveryRoute, recoveryPanel.results, recoveryPanel.routeKey, recoveryRoute]);
  const showNodeSeekVerification = verification.showNodeSeekVerification;
  const cancelLinuxDoCheckForInactiveApp = verification.cancelLinuxDoCheckForInactiveApp;
  useLayoutEffect(() => {
    const interrupt = () => {
      interruptNodeSeekCheck();
      cancelLinuxDoCheckForInactiveApp();
    };
    if (appActive) return subscribeBackground(interrupt);
    interrupt();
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
    (source, requestIsCurrent) => {
      if (
        !verificationAppActiveRef.current ||
        !enabledSourcesRef.current.includes(source) ||
        !canOpenAuthSurface(source) ||
        status.isProbeRunning(source)
      )
        return null;
      return beginVerificationDocument(source, {
        registry,
        requestIsCurrent,
        readSessionRuntimeSnapshot,
        prepareLinuxDoCookieResponseBarrier,
        linuxDoCookies,
        prepareAnonymousBrowser,
        isLoggingOut,
        handoffLinuxDoCookies
      });
    },
    () =>
      !!(
        webViewBlockMessage ||
        readLiveNetworkProxyStatus().blockMessage ||
        registry.visible ||
        recoveryPanel.phase !== 'idle'
      ),
    notify
  );
  function dispatchSurfaceClose(surface: AuthSurface, reason: AuthSurfaceCloseReason) {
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
        closeLinuxDoCreditPanel(reason);
        return 'linuxdo-panel-closed' as const;
      case 'linuxdo-store':
        closeStorePanel(reason);
        return 'linuxdo-panel-closed' as const;
      case 'linuxdo-packet':
        closeLinuxDoPacket(reason);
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
    promoteUnresolvedReconciliations(registry, 'linuxdo');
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
  const verificationSource = surfaces.active['site-verification']?.source;
  const mountedLinuxDoVerification = !!verificationPage && verificationSource === 'linuxdo';
  const mountedAccountDocument =
    mountLinuxDoWebView ||
    mountedLinuxDoVerification ||
    (!webViewBlockMessage && !!(linuxDoCredit.panel.document || storePanel));
  useLayoutEffect(() => {
    linuxDoCookies.observeMount('account', mountedAccountDocument);
  }, [linuxDoCookies, mountedAccountDocument]);
  const nodeSeekPanelGeneration = showLoginPanel ? surfaces.active['nodeseek-login']?.generation : undefined;
  const { level: linuxDoLevel, resetLinuxDoLevelState } = useLinuxDoLevel({
    isAccountCenterFocused,
    subscribeNavigation: recoveryNavigation.subscribe,
    notify,
    linuxDoLevelPlan: resolveForumReadPlan('linuxdo', 'level', linuxDoSourceEnabled, sessionForRender('linuxdo')),
    moreSectionActive,
    forumVerificationActive: recoveryPanel.phase !== 'idle',
    showLinuxDoVerification: verification.showLinuxDoVerification,
    showConnectVerification,
    reconcileAccount: () => reconcileAccountStatus('linuxdo', { foreground: true }),
    readGateway
  });
  const nodeSeekLogin = useNodeSeekLoginPanel({
    commitNodeSeekWebViewUserAgent,
    nodeSeekPanelGeneration,
    notify,
    onLoginWebViewFailure: finishCredentialFillForLoginFailure,
    reconcileAccountStatus: reconcileAuthSurfaceAccountStatus
  });
  const loginClear = useLoginClearCommands({
    clearLoginState,
    notify,
    resetLinuxDoLevelState,
    resetLinuxDoWebView: verification.resetLinuxDoWebView,
    webViewRef
  });
  const { changeLinuxDoPanel } = verification;
  const openWebLogin = useCallback(
    (site: 'linuxdo' | 'nodeseek', fill: boolean, websiteOnly?: boolean) => {
      if (site === 'linuxdo') {
        if (!changeLinuxDoPanel(true, websiteOnly)) return;
      } else changeNodeSeekLoginPanel(true);
      if (fill) requestWebViewCredentialFill(site);
      else cancelFill();
    },
    [changeLinuxDoPanel, changeNodeSeekLoginPanel, requestWebViewCredentialFill, cancelFill]
  );
  const prepareCustomLoginSurfaceOpen = useCallback(
    (surface: AccountSurface) => {
      prepareAuthSurfaceOpen(surface);
      if (surface === 'linuxdo-login') {
        const handOverOpenTicket = isLinuxDoPanelVisible() && registry.active['linuxdo-login']?.phase === 'open';
        closeLinuxDoPanel(true, 'switch-surface', { keepTicket: handOverOpenTicket });
      } else if (surface === 'nodeseek-login') {
        if (authSurfaceVisible('nodeseek-login') && getActiveLogin() !== 'nodeseek') {
          changeNodeSeekLoginPanel(false, 'switch-surface');
        }
      }
    },
    [
      registry,
      authSurfaceVisible,
      changeNodeSeekLoginPanel,
      closeLinuxDoPanel,
      isLinuxDoPanelVisible,
      prepareAuthSurfaceOpen,
      getActiveLogin
    ]
  );
  const customLogin = useCustomLoginController({
    login,
    appActive,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    canOpenAuthSurface,
    canPrepareCredentialFill,
    clearCredentialLoginIntent,
    prepareNativeFill: credentials.prepareNativeFill,
    clearLoginState,
    commitLinuxDoWebViewUserAgent,
    commitNodeSeekWebViewUserAgent,
    credentialSummaries: credentials.credentialSummaries,
    enabledSourcesRef,
    ensureNetworkProxyReady: ensureNetworkProxyReadyForAuth,
    fetcher,
    fillNativeForm: credentials.fillNativeForm,
    finishAuthSurfaceTicket,
    getWebViewPreparation,
    handoffLinuxDoCookies,
    isNativeFillPending: credentials.isNativeFillPending,
    loginNavigation,
    nativeFillPendingSite: credentials.nativeFillPendingSite,
    notify,
    onConfirmedReauthentication: commitAccountStatusChange,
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
  function closeMatchingLogin(surface: AuthSurface, reason: AuthSurfaceCloseReason): boolean {
    const activeSite = getActiveLogin();
    if (!activeSite || `${activeSite}-login` !== surface) return false;
    customLogin.closeCustomLogin(reason);
    return true;
  }
  const waitForLoginIdentity = linuxDoSourceEnabled && !isSiteReady('linuxdo');
  const handledAuthRedirectIdRef = useRef(0);
  useLayoutEffect(() => {
    if (
      linuxDoLogout ||
      !hasCommittedSourceSettings ||
      waitForLoginIdentity ||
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
    waitForLoginIdentity,
    discourseAuthRedirect,
    handleDiscourseAuthRedirect,
    initialAuthDeepLinkSettled,
    onInitialAuthDeepLinkSettledRef,
    linuxDoLogout
  ]);
  const checkSiteAccount = (site: SessionSite) =>
    reconcileAccountStatus(site, { foreground: true, yaohuoIdentityOnly: true });
  const offerAccountVerification = useLatestCallback(
    (site: SessionSite, purpose: 'account' | 'logout', origin?: () => boolean) => {
      if (!origin && !isAccountCenterFocused()) return false;
      const originIsCurrent = origin ?? captureVerificationOrigin();
      const scope = readSessionRuntimeSnapshot(site);
      const preparation = registry.preparations[site];
      const owner = authSurfaceLifetimeRef.current.signal;
      const isCurrent = () => {
        const active = readSessionRuntimeSnapshot(site);
        return (
          !owner.aborted &&
          originIsCurrent() &&
          active.sourceEnabled === true &&
          isSameSessionScope(active, scope) &&
          registry.preparations[site] === preparation &&
          !isLoggingOut(site) &&
          registry.visible === null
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
          if (result.status === 'stale' || !originIsCurrent()) return;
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
  const handleAccountCenterCommand = useAccountCenterCommands({
    notify,
    writeCredential: credentials.writeCredential,
    openLogin: (site, fill, message) =>
      customLogin.openCustomLogin(site, fill, { notice: message ? { tone: 'info', message } : null }),
    openChallenge: () => openWebLogin('linuxdo', false, true),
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
    getCheckOrigin: captureVerificationOrigin,
    logout: (site) => {
      const originIsCurrent = captureVerificationOrigin();
      return startSiteLogout(site, {
        probeAfterLogout,
        status,
        readSessionRuntimeSnapshot,
        registry,
        owner: authSurfaceLifetimeRef.current.signal,
        acquireLogoutRoute: networkReads?.signal ?? ensureNetworkProxyReadyForAuth,
        cancelLinuxDoBrowserHandoff,
        clearManagedLoginState,
        setLinuxDoBarrier,
        handoffLinuxDoCookies,
        getVisibleContentSources,
        checkSiteAccount,
        offerAccountVerification: (source, purpose) =>
          isAccountCenterFocused() && offerAccountVerification(source, purpose, originIsCurrent)
      });
    },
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
  const showYaohuoLogin = useLatestCallback((message: string = '请先登录妖火。') => {
    void handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo', message, origin: 'route' });
  });
  const requestReadVerification: RequestReadVerification = useLatestCallback(async (site, message, recovery) => {
    if (site === 'linuxdo') return showLinuxDoVerification(message, recovery);
    if (site === 'nodeseek') {
      const allowed =
        verificationAppActiveRef.current &&
        !getActiveLogin() &&
        activeVerification() !== 'linuxdo' &&
        canOpenAuthSurface(site) &&
        enabledSourcesRef.current.includes(site);
      const result = requestNodeSeekRecovery(recovery, allowed);
      if (result === 'duplicate') return true;
      if (result === 'accepted') return showNodeSeekVerification(message);
    } else if (showReadVerification(site, recovery)) return true;

    if (verificationAppActiveRef.current && recovery.explicit && recovery.isCurrent())
      notify('暂时无法打开网站验证，请稍后重试。');
    recovery.cancel?.();
    return false;
  });
  const checkNodeSeekLoginAndRetry = () =>
    checkNodeSeekRecovery({
      currentSurface: () => {
        if (
          !verificationAppActiveRef.current ||
          !authSurfaceVisible('nodeseek-login') ||
          !enabledSourcesRef.current.includes('nodeseek')
        )
          return null;
        const surface = registry.active['nodeseek-login'];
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
    const surface = registry.visible;
    if (!surface) return null;
    return closeAuthSurface(surface, 'hardware-back');
  });

  const nodeSeek = useNodeSeekAttendance({
    readGateway,
    snapshot: nodeSeekSession,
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
    openWebLogin,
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
      linuxDoWebViewError: browser.error,
      linuxDoWebViewKey: browser.key,
      linuxDoWebViewRef,
      linuxDoWebViewUserAgent,
      commitLinuxDoWebViewUserAgent,
      commitNodeSeekWebViewUserAgent,
      loadingLinuxDoPage: browser.phase === 'preparing' || browser.phase === 'loading',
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
      checkRestoredAccount,
      retrySiteRestore,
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
        open: openLinuxDoCredit,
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
      requestReadVerification,
      showLinuxDoVerification,
      surfaces: {
        linuxdo: linuxDoPanelVisible || showLinuxDoCreditPanel || showStorePanel || verificationSource === 'linuxdo',
        nodeseek: showLoginPanel || verificationSource === 'nodeseek',
        yaohuo: showYaohuoLoginPanel || verificationSource === 'yaohuo'
      }
    }
  };
}
