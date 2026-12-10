import { useMemo, type ReactNode } from 'react';
import { useReaderRuntime } from './useReaderRuntime';
import { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import type { MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import type { TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import type { UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import { nodeSeekUserIdForSession } from '@/domain/session/siteSessionState';
import { useAppTheme } from './useAppTheme';
import { useEffectiveReaderFontSettings } from '@/ui/theme/useReaderFonts';
import { useForumCatalogRuntime, type ForumCatalogRuntimeOptions } from './useForumCatalogRuntime';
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
  openLinuxDoCreditRoute,
  openNotificationsRoute
} from './appNavigation';
import { canonicalEnabledSourcesKey, projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { useContentSourceQueryCleanup } from './useContentSourceQueryCleanup';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { useDiscourseVisited } from '@/platform/query/useDiscourseVisited';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useAppTopicNavigationRuntime } from './useAppTopicNavigationRuntime';

type RuntimeRoutes = NonNullable<ReturnType<typeof useAppRuntime>['routes']>;

export function ForumCatalogRoutes({
  options,
  routes,
  children
}: {
  options: ForumCatalogRuntimeOptions;
  routes: RuntimeRoutes | null;
  children: (
    routes: RuntimeRoutes & {
      feedRouteRuntime: FeedRouteRuntimeValue;
      searchRouteRuntime: SearchRouteRuntimeValue;
    }
  ) => ReactNode;
}) {
  const { categories } = useForumCatalogRuntime(options);
  const feed = routes?.feedRouteRuntime;
  const search = routes?.searchRouteRuntime;
  const feedRouteRuntime = useMemo(() => feed && { ...feed, catalogCategories: categories }, [feed, categories]);
  const searchRouteRuntime = useMemo(
    () => search && { ...search, catalogCategories: categories },
    [search, categories]
  );

  // Query enablement changes on reader focus even when the cached category data stays the same.
  return useMemo(
    () =>
      routes && feedRouteRuntime && searchRouteRuntime
        ? children({ ...routes, feedRouteRuntime, searchRouteRuntime })
        : null,
    [children, routes, feedRouteRuntime, searchRouteRuntime]
  );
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
    notificationSources: enabledNotificationSources,
    sessionSources: enabledSessionSources
  } = contentSourceProjection;
  const enabledFeedSources = enabledSources;
  const enabledSourcesKey = settingsTrusted ? canonicalEnabledSourcesKey(readerData.settings.contentSources) : '';
  useContentSourceQueryCleanup(enabledSources, enabledSourcesKey);

  const accountRuntime = useAccountRuntime({
    appActive,
    beforeRequest: ensureNetworkProxyReady,
    contentSourcesReady: settingsTrusted,
    discourseAuthRedirect: lifecycle.discourseAuthRedirect ?? null,
    enabledSources,
    fetcher: networkProxyFetcher,
    initialAuthDeepLinkSettled: lifecycle.initialAuthDeepLinkSettled ?? true,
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
        if (source === 'linuxdo') await showLinuxDoVerification(message, request);
        else if (source === 'nodeseek')
          requestNodeSeekVerification(message, request && 'queryKey' in request ? request : undefined);
        else showYaohuoLogin(message);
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
      requestNodeSeekVerification,
      showLinuxDoVerification,
      showYaohuoLogin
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

  const forumCatalog: ForumCatalogRuntimeOptions = {
    active:
      settingsTrusted && sessionsReady && (sharedScreen === 'feed' || sharedScreen === 'search') && !showLinuxDoPanel,
    deferSecondary: sharedScreen === 'feed' && !feedContentReady,
    enabledFeedSources,
    onSettled: readerDataLoaded && sessionsReady ? onCatalogSettled : undefined,
    readGateway,
    sessionEpochs: forumSessionEpochs
  };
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

  useAppBackHandler({ closeTopmostAccountSurface, getCurrentScreen });

  const topicRouteRuntime = useMemo<TopicRouteRuntimeValue>(
    () => ({
      enabledSources,
      entryPrefetch,
      account: {
        beginLinuxDoPacketAuthorization,
        sessionEpochs: forumSessionEpochs,
        sessionViewModels: accountSessionViewModels,
        ensureNodeImageApiKey,
        ensureWritableSession,
        isWritableSessionTicketCurrent,
        getLinuxDoUserAgent,
        getNodeSeekUserAgent,
        nodeSeekUserId: effectiveNodeSeekUserId,
        onSessionExpired,
        requestAccountRecheck,
        readGateway,
        reconcileAccountStatus,
        requestNodeSeekVerification,
        showLinuxDoVerification,
        showYaohuoLogin
      },
      appActive,
      contentWidth,
      ensureNetworkProxyReady,
      fetcher: networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      notify,
      reader: {
        commit: commitReaderData,
        data: readerView,
        dataRef: readerDataRef
      },
      readerStyle: readerStyleContext
    }),
    [
      enabledSources,
      accountSessionViewModels,
      appActive,
      beginLinuxDoPacketAuthorization,
      commitReaderData,
      contentWidth,
      effectiveNodeSeekUserId,
      entryPrefetch,
      ensureNetworkProxyReady,
      ensureNodeImageApiKey,
      ensureWritableSession,
      forumSessionEpochs,
      isWritableSessionTicketCurrent,
      getLinuxDoUserAgent,
      networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      getNodeSeekUserAgent,
      notify,
      onSessionExpired,
      readGateway,
      requestAccountRecheck,
      readerView,
      readerDataRef,
      readerStyleContext,
      reconcileAccountStatus,
      requestNodeSeekVerification,
      showLinuxDoVerification,
      showYaohuoLogin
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
      openAccount: (source, message, recovery) => {
        if (source === 'linuxdo') return showLinuxDoVerification(message, recovery);
        else if (source === 'nodeseek') requestNodeSeekVerification(message || '请登录 NodeSeek');
        else showYaohuoLogin(message);
      },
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
      showLinuxDoVerification,
      requestNodeSeekVerification,
      showYaohuoLogin,
      notify
    ]
  );

  const userRouteRuntime = useMemo<UserRouteRuntimeValue>(
    () => ({
      enabledSources,
      account: {
        readGateway,
        reconcileAccountStatus,
        requestNodeSeekVerification,
        sessionEpochs: forumSessionEpochs,
        showLinuxDoVerification,
        showYaohuoLogin
      },
      nodeSeekMessaging: {
        identityKey: notificationsRuntime.identityKeys.nodeseek,
        available: notificationsRuntime.activeSources.includes('nodeseek')
      },
      notify,
      reader: {
        commit: commitReaderData,
        data: readerView,
        dataRef: readerDataRef
      },
      topicStateIndex
    }),
    [
      enabledSources,
      commitReaderData,
      forumSessionEpochs,
      notificationsRuntime.identityKeys.nodeseek,
      notificationsRuntime.activeSources,
      notify,
      readGateway,
      readerView,
      readerDataRef,
      reconcileAccountStatus,
      requestNodeSeekVerification,
      showLinuxDoVerification,
      showYaohuoLogin,
      topicStateIndex
    ]
  );

  const showNodeSeekPanel = accountRuntime.hosts.surfaces.nodeseek;
  const feedRouteRuntime = useMemo<Omit<FeedRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      enabledSourcesKey,
      account: {
        linuxDoVerificationVisible: showLinuxDoPanel,
        nodeSeekVerificationVisible: showNodeSeekPanel,
        readGateway,
        requestNodeSeekVerification,
        sessionEpochs: forumSessionEpochs,
        showLinuxDoVerification,
        showYaohuoLogin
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
      enabledSources,
      enabledSourcesKey,
      forumSessionEpochs,
      onFeedInitialContentReady,
      notify,
      readGateway,
      readerView,
      readerDataLoaded,
      requestNodeSeekVerification,
      showLinuxDoPanel,
      showNodeSeekPanel,
      showLinuxDoVerification,
      showYaohuoLogin,
      topicStateIndex
    ]
  );

  const searchRouteRuntime = useMemo<Omit<SearchRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      account: {
        linuxDoVerificationVisible: showLinuxDoPanel,
        readGateway,
        reconcileAccountStatus,
        requestNodeSeekVerification,
        sessionEpochs: forumSessionEpochs,
        sessionViewModels: accountSessionViewModels,
        showLinuxDoVerification,
        showYaohuoLogin
      },
      notify,
      topicStateIndex
    }),
    [
      enabledSources,
      accountSessionViewModels,
      forumSessionEpochs,
      notify,
      readGateway,
      reconcileAccountStatus,
      requestNodeSeekVerification,
      showLinuxDoPanel,
      showLinuxDoVerification,
      showYaohuoLogin,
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

  const moreAccountCommand = useLatestCallback(accountRuntime.center.handleAccountCenterCommand);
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
        command: moreAccountCommand,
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
      moreAccountCommand,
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
  return {
    forumCatalog,
    accountHost: accountRuntime.hosts.element,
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
    routes:
      readerDataLoaded && sessionsReady
        ? {
            topicComposerRouteRuntime,
            feedRouteRuntime,
            libraryRouteRuntime,
            moreBadgeState: notificationMoreBadgeState(
              Boolean(appUpdateInfo || updateRuntime.artifact),
              notificationsRuntime.unreadTotal > 0
            ),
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
    sessionEpochs: forumSessionEpochs,
    theme
  };
}
