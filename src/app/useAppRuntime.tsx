import { useMemo, type ReactNode } from 'react';
import { useReaderRuntime } from './useReaderRuntime';
import { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import type { StoreRouteRuntimeValue } from '@/features/store/StoreRouteRuntime';
import type { MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import type { TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import type { UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import { nodeSeekUserIdForSession } from '@/domain/session/siteSessionState';
import { useAppTheme } from './useAppTheme';
import { useEffectiveReaderFontSettings } from '@/ui/theme/useReaderFonts';
import { useForumCatalogRuntime, type ForumCatalogRuntimeOptions } from './useForumCatalogRuntime';
import { titleEmojiQuery } from '@/sources/emojiCatalog';
import { TopicTitleEmojiQueryContext } from '@/ui/topic/TopicTitleEmoji';
import { useAppBackHandler } from './useAppBackHandler';
import { useAppDiagnosticsRuntime } from './useAppDiagnosticsRuntime';
import { useAppLifecycleRuntime } from './useAppLifecycleRuntime';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import type { NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
import { moreBadgeState as notificationMoreBadgeState } from '@/ui/navigation/moreBadge';
import {
  currentRecoveryRoute,
  hasAppRoute,
  isAccountCenterFocused,
  openLibraryRoute,
  openNodeSeekCreditsRoute,
  openLinuxDoStoreRoute,
  openLinuxDoCreditRoute,
  openNotificationsRoute
} from './appNavigation';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { useContentSourceQueryCleanup } from './useContentSourceQueryCleanup';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { useDiscourseVisited } from '@/platform/query/useDiscourseVisited';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useAppTopicNavigationRuntime } from './useAppTopicNavigationRuntime';

type RuntimeRoutes = NonNullable<ReturnType<typeof useAppRuntime>['routes']>;
type CatalogOptions = ForumCatalogRuntimeOptions & { titleEmojiActive?: boolean };

export function ForumCatalogRoutes({
  options,
  routes,
  children
}: {
  options: CatalogOptions;
  routes: RuntimeRoutes | null;
  children: (
    routes: RuntimeRoutes & {
      feedRouteRuntime: FeedRouteRuntimeValue;
      searchRouteRuntime: SearchRouteRuntimeValue;
    }
  ) => ReactNode;
}) {
  const { categories } = useForumCatalogRuntime(options);
  const emojiQuery = useMemo(
    () => titleEmojiQuery(options.readGateway.getEmojiUrls, options.titleEmojiActive === true),
    [options.readGateway.getEmojiUrls, options.titleEmojiActive]
  );
  const feed = routes?.feedRouteRuntime;
  const search = routes?.searchRouteRuntime;
  const feedRouteRuntime = useMemo(() => feed && { ...feed, catalogCategories: categories }, [feed, categories]);
  const searchRouteRuntime = useMemo(
    () => search && { ...search, catalogCategories: categories },
    [search, categories]
  );

  // Query enablement changes on reader focus even when the cached category data stays the same.
  const content = useMemo(
    () =>
      routes && feedRouteRuntime && searchRouteRuntime
        ? children({ ...routes, feedRouteRuntime, searchRouteRuntime })
        : null,
    [children, routes, feedRouteRuntime, searchRouteRuntime]
  );
  return <TopicTitleEmojiQueryContext.Provider value={emojiQuery}>{content}</TopicTitleEmojiQueryContext.Provider>;
}

export function useAppRuntime() {
  const lifecycle = useAppLifecycleRuntime();
  const {
    appActive,
    getCurrentScreen,
    height,
    feedContentReady,
    initialForegroundReady,
    notify,
    onCatalogSettled,
    onFeedInitialContentReady,
    onReady: handleNavigationReady,
    onScreenChange: publishNavigationScreen,
    openUserRoute,
    sharedScreen,
    width
  } = lifecycle;
  const {
    commitReaderData,
    committedContentSources,
    readerData,
    readerDataLoaded,
    readerStatus,
    readerDataRef,
    importBackup,
    exportBackup
  } = useReaderRuntime({ notify });

  const { favorites, history, followedUsers, settings } = readerData;
  const readerView = useMemo(
    () => ({ favorites, history, followedUsers, settings }),
    [favorites, history, followedUsers, settings]
  );
  const { fontScale, listDensity } = readerData.settings;
  const typographySettings = useEffectiveReaderFontSettings(settings);
  const { appStyles, contentWidth, navigationTheme, readerStyleContext, theme } = useAppTheme(
    typographySettings,
    width
  );
  const networkRuntime = useNetworkProxyRuntime({ notify, decorateTransport: withLinuxDoPresence });
  const {
    ensureNetworkProxyReady,
    networkProxyFetcher,
    proxyState: networkProxyState,
    readCurrentNetworkProxyStatus,
    webViewBlockMessage: networkProxyWebViewBlockMessage
  } = networkRuntime;
  const settingsTrusted = readerStatus === 'ready';
  const contentSourceProjection = useMemo(
    () => projectContentSourcePreferences(readerData.settings.contentSources, settingsTrusted),
    [readerData.settings.contentSources, settingsTrusted]
  );
  const committedNotificationSources = useMemo(
    () => ({
      enabled: projectContentSourcePreferences(committedContentSources.preferences, settingsTrusted)
        .notificationSources,
      disableCounts: committedContentSources.disableCounts
    }),
    [committedContentSources, settingsTrusted]
  );
  const {
    enabledSources,
    enabledSourcesKey,
    notificationSources: enabledNotificationSources,
    sessionSources: enabledSessionSources
  } = contentSourceProjection;
  useContentSourceQueryCleanup(enabledSources, enabledSourcesKey);

  const accountRuntime = useAccountRuntime({
    appActive,
    beforeRequest: ensureNetworkProxyReady,
    contentSourcesReady: settingsTrusted,
    discourseAuthRedirect: lifecycle.discourseAuthRedirect ?? null,
    enabledSources,
    fetcher: networkProxyFetcher,
    initialAuthDeepLinkSettled: lifecycle.initialAuthDeepLinkSettled,
    isAccountCenterFocused,
    loginNavigation: lifecycle.loginNavigation,
    notify,
    nodeSeekRecoveryThreshold: readerData.settings.nodeSeekRecoveryThreshold,
    onInitialAuthDeepLinkSettled: lifecycle.settleInitialAuthDeepLink,
    openUser: openUserRoute,
    proxyEnabled: networkProxyState.enabled,
    readCurrentNetworkProxyStatus,
    ready: readerDataLoaded,
    recoveryNavigation: {
      getPublishedRoute: lifecycle.getPublishedRecoveryRoute,
      getRoute: currentRecoveryRoute,
      hasRoute: hasAppRoute,
      subscribe: lifecycle.subscribeNavigation,
      tabBarHeight: lifecycle.tabBarHeight
    },
    screen: sharedScreen,
    webViewBlockMessage: networkProxyWebViewBlockMessage
  });
  const updateRuntime = useAppUpdateRuntime({
    autoCheck: initialForegroundReady,
    beforeRequest: ensureNetworkProxyReady,
    fetcher: networkProxyFetcher,
    notify
  });
  const readingState = useDiscourseVisited(accountRuntime.read.readGateway.reading?.scope());
  const nextTopicStateIndex = useMemo(
    () => createTopicListItemStateIndex({ favorites, history, settings: { listDensity }, reading: readingState }),
    [favorites, history, listDensity, readingState]
  );
  const {
    accountSessionViewModels,
    forumSessionEpochs,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    notificationFetcher,
    notificationPrivateAccessAllowed,
    readGateway,
    reconcileAccountStatus,
    sessionsReady,
    statusBusy
  } = accountRuntime.read;
  const topicMediaLane = (source: 'linuxdo' | 'nodeseek' | 'yaohuo') => {
    const plan = readGateway.getReadPlan(source, 'topic');
    return plan.state === 'ready' && plan.lane === 'authenticated' ? ('authenticated' as const) : ('public' as const);
  };
  const linuxDoMediaLane = topicMediaLane('linuxdo');
  const nodeSeekMediaLane = topicMediaLane('nodeseek');
  const yaohuoMediaLane = topicMediaLane('yaohuo');
  const mediaReadLanes = useMemo(
    () => ({
      linuxdo: linuxDoMediaLane,
      nodeseek: nodeSeekMediaLane,
      yaohuo: yaohuoMediaLane
    }),
    [linuxDoMediaLane, nodeSeekMediaLane, yaohuoMediaLane]
  );
  const {
    ensureNodeImageApiKey,
    ensureWritableSession,
    isWritableSessionTicketCurrent,
    onSessionExpired,
    requestAccountRecheck
  } = accountRuntime.write;
  const {
    beginLinuxDoPacketAuthorization,
    closeTopmostSurface: closeTopmostAccountSurface,
    linuxDoVerificationVisible: showLinuxDoPanel,
    requestNodeSeekVerification,
    showLinuxDoVerification,
    showYaohuoLogin
  } = accountRuntime.hosts;
  const accountCommand = useLatestCallback(accountRuntime.center.handleAccountCenterCommand);
  const openAccountSurface = useLatestCallback(createAccountSurfaceOpener(accountRuntime));
  const {
    entryPrefetch,
    topicStateIndex,
    onScreenChange: handleNavigationScreenChange
  } = useAppTopicNavigationRuntime({
    appActive,
    enabledSources,
    readGateway,
    sessionEpochs: forumSessionEpochs,
    sessions: accountSessionViewModels,
    sessionsReady,
    publishNavigationScreen,
    cardIndex: nextTopicStateIndex
  });
  const nodeSeekMediaUserAgent = getNodeSeekUserAgent();
  const effectiveNodeSeekUserId = nodeSeekUserIdForSession(accountSessionViewModels.nodeseek);
  const notificationsRuntime = useNotificationsRuntime({
    appActive,
    contentSourcesReady: settingsTrusted,
    enabledNotificationSources,
    committedNotificationSources,
    fetcher: notificationFetcher,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    onSessionExpired,
    requestAccountRecheck,
    openSource: openNotificationsRoute,
    privateAccessAllowed: notificationPrivateAccessAllowed,
    remoteReady: initialForegroundReady && sessionsReady,
    sessionEpochs: forumSessionEpochs,
    sessions: accountSessionViewModels
  });
  const notificationRouteRuntime = useMemo<NotificationRouteRuntimeValue>(
    () => ({
      ...notificationsRuntime,
      composer: {
        ensureNodeImageApiKey,
        ensureWritableSession,
        getDiscourseEmojiUrls: readGateway.getEmojiUrls,
        isWritableSessionTicketCurrent
      },
      contentWidth,
      notify,
      reconcileAccountStatus,
      openAccountSurface: async (source, message, request) => {
        await openAccountSurface(source, message, request);
      }
    }),
    [
      contentWidth,
      ensureNodeImageApiKey,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      notificationsRuntime,
      notify,
      readGateway.getEmojiUrls,
      reconcileAccountStatus,
      openAccountSurface
    ]
  );
  const { onNavigationReady: handleNotificationNavigationReady } = notificationsRuntime;
  const onNavigationReady = useMemo(
    () => () => {
      handleNotificationNavigationReady();
      handleNavigationReady();
    },
    [handleNavigationReady, handleNotificationNavigationReady]
  );

  const {
    linuxdo: linuxDoSurface,
    nodeseek: showNodeSeekPanel,
    yaohuo: showYaohuoPanel
  } = accountRuntime.hosts.surfaces;
  const catalogsReady = settingsTrusted && sessionsReady && !linuxDoSurface && !showNodeSeekPanel && !showYaohuoPanel;
  const forumCatalogActive = catalogsReady && (sharedScreen === 'feed' || sharedScreen === 'search');
  const forumCatalogDeferSecondary = sharedScreen === 'feed' && !feedContentReady;
  const titleEmojiActive =
    appActive &&
    catalogsReady &&
    !forumCatalogDeferSecondary &&
    enabledSources.includes('linuxdo') &&
    !accountSessionViewModels.linuxdo.isVerifying &&
    accountSessionViewModels.linuxdo.status !== 'verification-required' &&
    (forumCatalogActive || sharedScreen === 'user');
  const forumCatalogOnSettled = readerDataLoaded && sessionsReady ? onCatalogSettled : undefined;
  const forumCatalog = useMemo<CatalogOptions>(
    () => ({
      titleEmojiActive,
      active: forumCatalogActive,
      deferSecondary: forumCatalogDeferSecondary,
      enabledFeedSources: enabledSources,
      onSettled: forumCatalogOnSettled,
      readGateway,
      sessionEpochs: forumSessionEpochs
    }),
    [
      enabledSources,
      forumCatalogActive,
      forumCatalogDeferSecondary,
      forumCatalogOnSettled,
      forumSessionEpochs,
      readGateway,
      titleEmojiActive
    ]
  );
  const { appUpdateBusy, appUpdateInfo } = updateRuntime;
  const { metadata: diagnosticMetadata } = useAppDiagnosticsRuntime({
    accountSessionViewModels,
    appUpdateBusy,
    dimensions: { height, width },
    fontScale,
    getCurrentScreen,
    proxyEnabled: networkProxyState.enabled,
    statusBusy,
    subscribeNavigation: lifecycle.subscribeNavigation,
    themeDark: theme.dark
  });

  const routesReady = readerDataLoaded && sessionsReady;
  const showExitHint = useAppBackHandler({
    routesReady,
    linuxDoVerificationVisible: showLinuxDoPanel,
    closeTopmostAccountSurface,
    getCurrentScreen,
    subscribeNavigation: lifecycle.subscribeNavigation
  });

  const readingAccount = useMemo(
    () => ({
      readGateway,
      sessionEpochs: forumSessionEpochs,
      openLogin: openAccountSurface,
      requestNodeSeekVerification,
      showLinuxDoVerification,
      showYaohuoLogin
    }),
    [
      readGateway,
      forumSessionEpochs,
      openAccountSurface,
      requestNodeSeekVerification,
      showLinuxDoVerification,
      showYaohuoLogin
    ]
  );
  const readerContext = useMemo(
    () => ({ commit: commitReaderData, data: readerView, dataRef: readerDataRef }),
    [commitReaderData, readerView, readerDataRef]
  );

  const topicRouteRuntime = useMemo<TopicRouteRuntimeValue>(
    () => ({
      enabledSources,
      entryPrefetch,
      account: {
        ...readingAccount,
        beginLinuxDoPacketAuthorization,
        sessionViewModels: accountSessionViewModels,
        ensureNodeImageApiKey,
        ensureWritableSession,
        isWritableSessionTicketCurrent,
        getLinuxDoUserAgent,
        getNodeSeekUserAgent,
        nodeSeekUserId: effectiveNodeSeekUserId,
        onSessionExpired,
        requestAccountRecheck,
        reconcileAccountStatus
      },
      appActive,
      contentWidth,
      ensureNetworkProxyReady,
      fetcher: networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      notify,
      reader: readerContext,
      readerStyle: readerStyleContext
    }),
    [
      readingAccount,
      readerContext,
      enabledSources,
      accountSessionViewModels,
      appActive,
      beginLinuxDoPacketAuthorization,
      contentWidth,
      effectiveNodeSeekUserId,
      entryPrefetch,
      ensureNetworkProxyReady,
      ensureNodeImageApiKey,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      getLinuxDoUserAgent,
      networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      getNodeSeekUserAgent,
      notify,
      onSessionExpired,
      requestAccountRecheck,
      readerStyleContext,
      reconcileAccountStatus
    ]
  );

  const topicComposerRouteRuntime = useMemo<TopicComposerRouteRuntimeValue>(
    () => ({
      enabledSources,
      sessions: accountSessionViewModels,
      sessionEpochs: forumSessionEpochs,
      appActive,
      fetcher: networkProxyFetcher,
      ensureNetworkProxyReady,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      ensureNodeImageApiKey,
      getUserAgent: (source) => (source === 'nodeseek' ? getNodeSeekUserAgent() : getLinuxDoUserAgent()),
      getEmojiUrls: readGateway.getEmojiUrls,
      getReadPlan: readGateway.getReadPlan,
      getLinuxDoTopicCreationContext: readGateway.getLinuxDoTopicCreationContext,
      getTopicEditContext: readGateway.getTopicEditContext,
      getTopic: readGateway.getTopic,
      onSessionExpired,
      requestAccountRecheck,
      checkAccount: (site) => void accountCommand({ type: 'check-site', site }),
      openAccount: openAccountSurface,
      notify
    }),
    [
      enabledSources,
      accountSessionViewModels,
      forumSessionEpochs,
      appActive,
      networkProxyFetcher,
      ensureNetworkProxyReady,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      ensureNodeImageApiKey,
      getNodeSeekUserAgent,
      getLinuxDoUserAgent,
      readGateway.getEmojiUrls,
      readGateway.getReadPlan,
      readGateway.getLinuxDoTopicCreationContext,
      readGateway.getTopicEditContext,
      readGateway.getTopic,
      onSessionExpired,
      requestAccountRecheck,
      accountCommand,
      openAccountSurface,
      notify
    ]
  );

  const userRouteRuntime = useMemo<UserRouteRuntimeValue>(
    () => ({
      enabledSources,
      account: {
        ...readingAccount,
        reconcileAccountStatus
      },
      nodeSeekMessaging: {
        identityKey: notificationsRuntime.identityKeys.nodeseek,
        available: notificationsRuntime.activeSources.includes('nodeseek')
      },
      notify,
      reader: readerContext,
      topicStateIndex
    }),
    [
      readingAccount,
      readerContext,
      enabledSources,
      notificationsRuntime.identityKeys.nodeseek,
      notificationsRuntime.activeSources,
      notify,
      reconcileAccountStatus,
      topicStateIndex
    ]
  );

  const feedRouteRuntime = useMemo<Omit<FeedRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      enabledSourcesKey,
      account: {
        ...readingAccount,
        linuxDoVerificationVisible: linuxDoSurface,
        nodeSeekVerificationVisible: showNodeSeekPanel,
        yaohuoVerificationVisible: showYaohuoPanel
      },
      notify,
      reader: {
        data: readerView,
        loaded: readerDataLoaded
      },
      onInitialContentReady: onFeedInitialContentReady,
      topicStateIndex
    }),
    [
      readingAccount,
      enabledSources,
      enabledSourcesKey,
      onFeedInitialContentReady,
      notify,
      readerView,
      readerDataLoaded,
      linuxDoSurface,
      showNodeSeekPanel,
      showYaohuoPanel,
      topicStateIndex
    ]
  );

  const searchRouteRuntime = useMemo<Omit<SearchRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      account: {
        ...readingAccount,
        linuxDoVerificationVisible: showLinuxDoPanel,
        reconcileAccountStatus,
        sessionViewModels: accountSessionViewModels
      },
      notify,
      topicStateIndex
    }),
    [
      readingAccount,
      enabledSources,
      accountSessionViewModels,
      notify,
      reconcileAccountStatus,
      showLinuxDoPanel,
      topicStateIndex
    ]
  );

  const libraryRouteRuntime = useMemo<LibraryRouteRuntimeValue>(
    () => ({
      readingGateway: readGateway,
      enabledSources,
      notify,
      reader: {
        commit: commitReaderData,
        data: readerData,
        dataRef: readerDataRef,
        loaded: readerDataLoaded
      },
      topicStateIndex
    }),
    [
      readGateway,
      commitReaderData,
      enabledSources,
      notify,
      readerData,
      readerDataLoaded,
      readerDataRef,
      topicStateIndex
    ]
  );

  const refreshMoreLinuxDoLevel = useLatestCallback(accountRuntime.center.account.refreshLinuxDoLevel);
  const closeMoreAccountPanels = useLatestCallback(accountRuntime.hosts.closePanels);
  const moreAccountRuntime = useMemo<MoreRouteRuntimeValue['account']>(
    () => ({
      active: appActive,
      enabledSessionSources,
      read: {
        gateway: readGateway,
        sessionEpochs: forumSessionEpochs,
        sessions: accountRuntime.read.accountSessionViewModels,
        statusBusy: accountRuntime.read.statusBusy
      },
      center: {
        linuxDoCredit: {
          open: accountRuntime.center.linuxDoCredit.open,
          connectSilently: accountRuntime.center.linuxDoCredit.connectSilently,
          busy: accountRuntime.center.linuxDoCredit.busy
        },
        openLinuxDoStore: openLinuxDoStoreRoute,
        openLinuxDoCredit: () => {
          const session = accountRuntime.read.accountSessionViewModels.linuxdo;
          const user = session.currentUser;
          if (user && session.canWrite && session.identityTrust === 'confirmed') {
            openLinuxDoCreditRoute({
              identityKey: `linuxdo:${user.id}`,
              userId: user.id,
              username: user.username || user.id
            });
          }
        },
        openCredits: (currency) => {
          const user = accountRuntime.read.accountSessionViewModels.nodeseek.currentUser;
          if (user && accountRuntime.read.accountSessionViewModels.nodeseek.canWrite) {
            openNodeSeekCreditsRoute({ identityKey: `nodeseek:${user.id}`, userId: user.id, currency });
          }
        },
        command: accountCommand,
        credentials: {
          summaries: accountRuntime.center.credentials.credentialSummaries,
          pendingFillSite: accountRuntime.center.credentials.pendingCredentialFillSite
        },
        linuxDoLevel: {
          busy: accountRuntime.center.account.linuxDoLevelBusy,
          error: accountRuntime.center.account.linuxDoLevelError,
          profile: accountRuntime.center.account.linuxDoLevelProfile,
          refresh: refreshMoreLinuxDoLevel
        },
        nodeImageKey: accountRuntime.center.nodeImage.key,
        nodeSeek: {
          busy: accountRuntime.center.nodeSeek.busy,
          state: accountRuntime.center.nodeSeek.state,
          checkIn: accountRuntime.center.nodeSeek.checkIn,
          observeBoard: accountRuntime.center.nodeSeek.observeBoard
        }
      },
      surfaces: {
        closeAll: closeMoreAccountPanels,
        linuxdo: accountRuntime.hosts.surfaces.linuxdo,
        nodeseek: accountRuntime.hosts.surfaces.nodeseek,
        yaohuo: accountRuntime.hosts.surfaces.yaohuo
      }
    }),
    [
      appActive,
      enabledSessionSources,
      readGateway,
      forumSessionEpochs,
      accountRuntime.read.accountSessionViewModels,
      accountRuntime.read.statusBusy,
      accountCommand,
      accountRuntime.center.linuxDoCredit.open,
      accountRuntime.center.linuxDoCredit.connectSilently,
      accountRuntime.center.linuxDoCredit.busy,
      accountRuntime.center.credentials.credentialSummaries,
      accountRuntime.center.credentials.pendingCredentialFillSite,
      accountRuntime.center.account.linuxDoLevelBusy,
      accountRuntime.center.account.linuxDoLevelError,
      accountRuntime.center.account.linuxDoLevelProfile,
      refreshMoreLinuxDoLevel,
      accountRuntime.center.nodeImage.key,
      accountRuntime.center.nodeSeek.busy,
      accountRuntime.center.nodeSeek.state,
      accountRuntime.center.nodeSeek.checkIn,
      accountRuntime.center.nodeSeek.observeBoard,
      closeMoreAccountPanels,
      accountRuntime.hosts.surfaces.linuxdo,
      accountRuntime.hosts.surfaces.nodeseek,
      accountRuntime.hosts.surfaces.yaohuo
    ]
  );

  const moreLibraryRuntime = useMemo<MoreRouteRuntimeValue['library']>(
    () => ({
      open: (tab) => {
        openLibraryRoute(tab);
      }
    }),
    []
  );

  const moreProxyRuntime = useMemo<MoreRouteRuntimeValue['proxy']>(
    () => ({
      activeProfile: networkRuntime.activeProfile,
      applyError: networkRuntime.applyError,
      applyStatus: networkRuntime.applyStatus,
      canResetDamagedConfiguration: networkRuntime.canResetDamagedConfiguration,
      confirmedState: networkRuntime.confirmedState,
      effectiveMode: networkRuntime.effectiveMode,
      proxyState: networkRuntime.proxyState,
      summary: networkRuntime.summary,
      deleteProxyProfile: networkRuntime.deleteProxyProfile,
      selectProxyProfile: networkRuntime.selectProxyProfile,
      setNetworkMode: networkRuntime.setNetworkMode,
      networkProxyFetcher,
      upsertProxyProfile: networkRuntime.upsertProxyProfile
    }),
    [
      networkRuntime.activeProfile,
      networkRuntime.applyError,
      networkRuntime.applyStatus,
      networkRuntime.canResetDamagedConfiguration,
      networkRuntime.confirmedState,
      networkRuntime.effectiveMode,
      networkRuntime.proxyState,
      networkRuntime.summary,
      networkRuntime.deleteProxyProfile,
      networkRuntime.selectProxyProfile,
      networkRuntime.setNetworkMode,
      networkProxyFetcher,
      networkRuntime.upsertProxyProfile
    ]
  );

  const moreRouteRuntime = useMemo<MoreRouteRuntimeValue>(
    () => ({
      account: moreAccountRuntime,
      diagnostics: {
        getCurrentScreen,
        metadata: diagnosticMetadata
      },
      notify,
      library: moreLibraryRuntime,
      proxy: moreProxyRuntime,
      reader: {
        commit: commitReaderData,
        data: readerData,
        status: readerStatus,
        importBackup,
        exportBackup
      },
      update: updateRuntime
    }),
    [
      moreAccountRuntime,
      moreLibraryRuntime,
      moreProxyRuntime,
      commitReaderData,
      diagnosticMetadata,
      getCurrentScreen,
      notify,
      readerData,
      importBackup,
      readerStatus,
      updateRuntime,
      exportBackup
    ]
  );
  const storeRouteRuntime = useMemo<StoreRouteRuntimeValue>(
    () => ({
      active: appActive,
      enabled: enabledSessionSources.includes('linuxdo'),
      session: accountSessionViewModels.linuxdo,
      sessionEpoch: forumSessionEpochs.linuxdo,
      access: accountRuntime.center.store,
      fetcher: networkProxyFetcher,
      notify,
      login: () => {
        const session = accountSessionViewModels.linuxdo;
        if (session.status === 'verification-required') void accountCommand({ type: 'open-linuxdo-verification' });
        else if (session.currentUser || session.identityTrust === 'unknown')
          void accountCommand({ type: 'check-site', site: 'linuxdo' });
        else openAccountSurface('linuxdo');
      }
    }),
    [
      appActive,
      enabledSessionSources,
      accountSessionViewModels.linuxdo,
      forumSessionEpochs.linuxdo,
      accountRuntime.center.store,
      networkProxyFetcher,
      notify,
      accountCommand,
      openAccountSurface
    ]
  );
  const hasUpdateBadge = Boolean(appUpdateInfo || updateRuntime.artifact);
  const hasUnreadNotifications = notificationsRuntime.unreadTotal > 0;
  const moreBadgeState = useMemo(
    () => notificationMoreBadgeState(hasUpdateBadge, hasUnreadNotifications),
    [hasUnreadNotifications, hasUpdateBadge]
  );
  const routes = useMemo(
    () =>
      routesReady
        ? {
            topicComposerRouteRuntime,
            feedRouteRuntime,
            libraryRouteRuntime,
            moreBadgeState,
            storeRouteRuntime,
            moreRouteRuntime,
            navigationTheme,
            notificationRouteRuntime,
            onReady: onNavigationReady,
            onScreenChange: handleNavigationScreenChange,
            onBottomTabBarLayout: lifecycle.onBottomTabBarLayout,
            searchRouteRuntime,
            styles: appStyles,
            theme,
            topicRouteRuntime,
            userRouteRuntime
          }
        : null,
    [
      appStyles,
      feedRouteRuntime,
      handleNavigationScreenChange,
      libraryRouteRuntime,
      lifecycle.onBottomTabBarLayout,
      moreBadgeState,
      storeRouteRuntime,
      moreRouteRuntime,
      navigationTheme,
      notificationRouteRuntime,
      onNavigationReady,
      routesReady,
      searchRouteRuntime,
      theme,
      topicComposerRouteRuntime,
      topicRouteRuntime,
      userRouteRuntime
    ]
  );
  return {
    forumCatalog,
    accountHost: accountRuntime.hosts.element,
    ...(showExitHint ? { exitHintBottom: lifecycle.tabBarHeight ?? 72 } : {}),
    ...(accountRuntime.hosts.startupRecovery
      ? {
          startupRecovery: accountRuntime.hosts.startupRecovery
        }
      : {}),
    onUserInteraction: lifecycle.onUserInteraction,
    appStyles,
    mediaTransportIdentity: networkRuntime.applyStatus,
    mediaReadLanes,
    readerStyleContext,
    routes,
    sessionEpochs: forumSessionEpochs,
    theme
  };
}
