import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useReaderRuntime } from './useReaderRuntime';
import { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import { useAppTheme } from './useAppTheme';
import { useEffectiveReaderFontSettings } from '@/ui/theme/useReaderFonts';
import { useForumCatalogRuntime, type ForumCatalogRuntimeOptions } from './useForumCatalogRuntime';
import { titleEmojiQuery } from '@/sources/emojiCatalog';
import { TopicTitleEmojiQueryContext } from '@/ui/topic/TopicTitleEmoji';
import { useAppBackHandler } from './useAppBackHandler';
import { useAppDiagnosticsRuntime } from './useAppDiagnosticsRuntime';
import { useAppLifecycleRuntime } from './useAppLifecycleRuntime';
import { moreBadgeState as notificationMoreBadgeState } from '@/ui/navigation/moreBadge';
import { currentRecoveryRoute, hasAppRoute, isAccountCenterFocused } from './appNavigation';
import { useContentSourceQueryCleanup } from './useContentSourceQueryCleanup';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { useDiscourseVisited } from '@/platform/query/useDiscourseVisited';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useAppTopicNavigationRuntime } from './useAppTopicNavigationRuntime';
import { useMoreRoutes } from './routes/useMoreRoutes';
import { useNotificationRoute } from './routes/useNotificationRoute';
import { useTopicRoutes } from './routes/useTopicRoutes';
import { useReadingRoutes } from './routes/useReadingRoutes';

type RuntimeRoutes = NonNullable<ReturnType<typeof useAppRuntime>['routes']>;
type CatalogOptions = Omit<ForumCatalogRuntimeOptions, 'active' | 'deferSecondary'> &
  Pick<ReturnType<typeof useAppLifecycleRuntime>, 'getCurrentScreen' | 'subscribeNavigation' | 'feedContentReady'> & {
    ready: boolean;
    titleEmojiAllowed: boolean;
    getTitleEmojiUrls: Parameters<typeof titleEmojiQuery>[0];
  };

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
  // Keep route changes local to the queries whose access changes.
  const scope = useSyncExternalStore(options.subscribeNavigation, () => {
    if (!options.ready) return 'off';
    const screen = options.getCurrentScreen();
    if (screen === 'feed' && !options.feedContentReady) return 'first-feed';
    if (screen === 'feed' || screen === 'search') return 'lists';
    return screen === 'user' ? 'user' : 'off';
  });
  const { categories } = useForumCatalogRuntime({
    active: scope === 'first-feed' || scope === 'lists',
    deferSecondary: scope === 'first-feed',
    enabledFeedSources: options.enabledFeedSources,
    onSettled: options.onSettled,
    readGateway: options.readGateway
  });
  const titleEmojiActive = options.titleEmojiAllowed && (scope === 'lists' || scope === 'user');
  const emojiQuery = useMemo(
    () => titleEmojiQuery(options.getTitleEmojiUrls, titleEmojiActive),
    [options.getTitleEmojiUrls, titleEmojiActive]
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
    subscribeNavigation,
    width
  } = lifecycle;
  const reader = useReaderRuntime({ notify });
  const { commitReaderData, contentSources, readerData, readerDataLoaded, readerDataRef } = reader;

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
  const { hasCommittedSourceSettings, visibleContentSources, visibleSessionSources } = contentSources;
  useContentSourceQueryCleanup(visibleContentSources);

  const moreSectionActive = useSyncExternalStore(subscribeNavigation, () => getCurrentScreen() === 'more');
  const accountRuntime = useAccountRuntime({
    appActive,
    beforeRequest: ensureNetworkProxyReady,
    hasCommittedSourceSettings,
    discourseAuthRedirect: lifecycle.discourseAuthRedirect,
    visibleContentSources,
    fetcher: networkProxyFetcher,
    initialAuthDeepLinkSettled: lifecycle.initialAuthDeepLinkSettled,
    isAccountCenterFocused,
    loginNavigation: lifecycle.loginNavigation,
    notify,
    nodeSeekRecoveryThreshold: readerData.settings.nodeSeekRecoveryThreshold,
    onInitialAuthDeepLinkSettled: lifecycle.settleInitialAuthDeepLink,
    openUser: openUserRoute,
    networkReads: networkRuntime.networkReads,
    encryptedDns: networkRuntime.effectiveMode === 'doh',
    proxyEnabled: networkProxyState.enabled,
    readCurrentNetworkProxyStatus,
    readerDataLoaded,
    recoveryNavigation: {
      getPublishedRoute: lifecycle.getPublishedRecoveryRoute,
      getRoute: currentRecoveryRoute,
      hasRoute: hasAppRoute,
      subscribe: subscribeNavigation,
      tabBarHeight: lifecycle.tabBarHeight
    },
    moreSectionActive,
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
  const { accountSessionViewModels, forumSessionEpochs, readGateway, sessionsReady, statusBusy } = accountRuntime.read;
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
    beginLinuxDoPacketAuthorization,
    closeTopmostSurface: closeTopmostAccountSurface,
    linuxDoVerificationVisible: showLinuxDoPanel,
    requestNodeSeekVerification,
    showLinuxDoVerification,
    requestYaohuoVerification,
    showYaohuoLogin
  } = accountRuntime.hosts;
  const openAccountSurface = useLatestCallback(createAccountSurfaceOpener(accountRuntime));
  const {
    entryPrefetch,
    topicStateIndex,
    onScreenChange: handleNavigationScreenChange
  } = useAppTopicNavigationRuntime({
    appActive,
    enabledSources: visibleContentSources,
    readGateway,
    sessions: accountSessionViewModels,
    sessionsReady,
    publishNavigationScreen,
    cardIndex: nextTopicStateIndex
  });
  const {
    notificationRouteRuntime,
    onNavigationReady: handleNotificationNavigationReady,
    hasUnreadNotifications
  } = useNotificationRoute({
    appActive,
    contentSources,
    read: accountRuntime.read,
    write: accountRuntime.write,
    initialForegroundReady,
    contentWidth,
    notify,
    openAccountSurface
  });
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
  const catalogsReady =
    hasCommittedSourceSettings && sessionsReady && !linuxDoSurface && !showNodeSeekPanel && !showYaohuoPanel;
  const forumCatalog: CatalogOptions = {
    ready: catalogsReady,
    feedContentReady,
    enabledFeedSources: visibleContentSources,
    getCurrentScreen,
    onSettled: readerDataLoaded && sessionsReady ? onCatalogSettled : undefined,
    readGateway,
    getTitleEmojiUrls: readGateway.getEmojiUrls,
    subscribeNavigation,
    titleEmojiAllowed:
      appActive &&
      visibleContentSources.includes('linuxdo') &&
      !accountSessionViewModels.linuxdo.isVerifying &&
      accountSessionViewModels.linuxdo.status !== 'verification-required'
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
    subscribeNavigation,
    themeDark: theme.dark
  });

  const routesReady = readerDataLoaded && sessionsReady;
  const showExitHint = useAppBackHandler({
    routesReady,
    linuxDoVerificationVisible: showLinuxDoPanel,
    closeTopmostAccountSurface,
    getCurrentScreen,
    subscribeNavigation
  });

  const recovery = useMemo(
    () => ({ requestNodeSeekVerification, showLinuxDoVerification, requestYaohuoVerification, showYaohuoLogin }),
    [requestNodeSeekVerification, showLinuxDoVerification, requestYaohuoVerification, showYaohuoLogin]
  );
  const readerContext = useMemo(
    () => ({ commit: commitReaderData, data: readerView, dataRef: readerDataRef }),
    [commitReaderData, readerView, readerDataRef]
  );

  const { handleAccountCenterCommand } = accountRuntime.center;
  const checkAccount = useLatestCallback(
    (site: Parameters<typeof openAccountSurface>[0]) => void handleAccountCenterCommand({ type: 'check-site', site })
  );
  const { topicRouteRuntime, topicComposerRouteRuntime } = useTopicRoutes({
    enabledSources: visibleContentSources,
    appActive,
    contentWidth,
    entryPrefetch,
    reader: readerContext,
    readerStyle: readerStyleContext,
    notify,
    read: accountRuntime.read,
    write: accountRuntime.write,
    recovery,
    beginLinuxDoPacketAuthorization,
    openAccountSurface,
    checkAccount,
    network: networkRuntime
  });
  const { userRouteRuntime, feedRouteRuntime, searchRouteRuntime, libraryRouteRuntime } = useReadingRoutes({
    enabledSources: visibleContentSources,
    read: accountRuntime.read,
    recovery,
    surfaces: accountRuntime.hosts.surfaces,
    linuxDoVerificationVisible: showLinuxDoPanel,
    openAccountSurface,
    readerContext,
    reader,
    notifications: notificationRouteRuntime,
    onFeedInitialContentReady,
    notify,
    topicStateIndex
  });
  const { moreRouteRuntime, storeRouteRuntime } = useMoreRoutes({
    appActive,
    enabledSessionSources: visibleSessionSources,
    read: accountRuntime.read,
    center: accountRuntime.center,
    closePanels: accountRuntime.hosts.closePanels,
    surfaces: accountRuntime.hosts.surfaces,
    networkRuntime,
    reader,
    settings,
    getCurrentScreen,
    diagnosticMetadata,
    updateRuntime,
    notify
  });
  const hasUpdateBadge = Boolean(appUpdateInfo || updateRuntime.artifact);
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
