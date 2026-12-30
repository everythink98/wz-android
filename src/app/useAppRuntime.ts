import { useMemo, useSyncExternalStore } from 'react';
import { topicMediaLanes } from '@/domain/forum/readPlan';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import type { ReadGateway } from '@/sources/readGateway';
import { canReadTitleEmoji } from '@/sources/emojiCatalog';
import type { ForumCatalogRuntimeOptions } from './useForumCatalogRuntime';
import { useReaderRuntime } from './useReaderRuntime';
import { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import { useAppTheme } from './useAppTheme';
import { useEffectiveReaderFontSettings } from '@/ui/theme/useReaderFonts';
import { useAppBackHandler } from './useAppBackHandler';
import { useAppDiagnosticsRuntime } from './useAppDiagnosticsRuntime';
import { useAppLifecycleRuntime } from './useAppLifecycleRuntime';
import { currentRecoveryRoute, hasAppRoute, isAccountCenterFocused } from './appNavigation';
import { useContentSourceQueryCleanup } from './useContentSourceQueryCleanup';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { useDiscourseVisited } from '@/forum/useDiscourseVisited';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useAppTopicNavigationRuntime } from './useAppTopicNavigationRuntime';
import { useMoreRoutes } from './routes/useMoreRoutes';
import { useNotificationRoute } from './routes/useNotificationRoute';
import { useTopicRoutes } from './routes/useTopicRoutes';
import { useReadingRoutes } from './routes/useReadingRoutes';

type CatalogOptions = Omit<ForumCatalogRuntimeOptions, 'active' | 'deferSecondary'> &
  Pick<ReturnType<typeof useAppLifecycleRuntime>, 'getCurrentScreen' | 'subscribeNavigation' | 'feedContentReady'> & {
    ready: boolean;
    titleEmojiAllowed: boolean;
    readGateway: Pick<ReadGateway, 'getEmojiUrls'>;
  };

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

  const { favorites, history, settings } = readerData;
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
    restoreNetwork: networkRuntime.availableNetwork,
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
  const mediaReadLanes = useStableQueryValue(topicMediaLanes(readGateway.getReadPlan));
  const { closeTopmostSurface: closeTopmostAccountSurface, linuxDoVerificationVisible: showLinuxDoPanel } =
    accountRuntime.hosts;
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

  const { linuxdo, nodeseek, yaohuo } = accountRuntime.hosts.surfaces;
  const accountSurfaceActive = linuxdo || nodeseek || yaohuo;
  const forumCatalog: CatalogOptions = {
    ready: hasCommittedSourceSettings && sessionsReady && !accountSurfaceActive,
    feedContentReady,
    enabledFeedSources: visibleContentSources,
    getCurrentScreen,
    onSettled: readerDataLoaded && sessionsReady ? onCatalogSettled : undefined,
    readGateway,
    subscribeNavigation,
    titleEmojiAllowed: appActive && canReadTitleEmoji(visibleContentSources, accountSessionViewModels.linuxdo)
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

  const routesReady = readerDataLoaded;
  const showExitHint = useAppBackHandler({
    routesReady,
    linuxDoVerificationVisible: showLinuxDoPanel,
    closeTopmostAccountSurface,
    getCurrentScreen,
    subscribeNavigation
  });

  const topicReader = useMemo(
    () => ({ commit: commitReaderData, data: { favorites }, dataRef: readerDataRef }),
    [commitReaderData, favorites, readerDataRef]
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
    reader: topicReader,
    notify,
    read: accountRuntime.read,
    write: accountRuntime.write,
    hosts: accountRuntime.hosts,
    openAccountSurface,
    checkAccount,
    network: networkRuntime
  });
  const { userRouteRuntime, feedRouteRuntime, searchRouteRuntime, libraryRouteRuntime } = useReadingRoutes({
    availableNetwork: networkRuntime.availableNetwork,
    enabledSources: visibleContentSources,
    read: accountRuntime.read,
    hosts: accountRuntime.hosts,
    accountSurfaceActive,
    linuxDoVerificationVisible: showLinuxDoPanel,
    openAccountSurface,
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
    startupRecovery: accountRuntime.hosts.startupRecovery,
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
  const routes = routesReady
    ? {
        topicComposerRouteRuntime,
        feedRouteRuntime,
        libraryRouteRuntime,
        hasUnreadNotifications,
        hasUpdateBadge,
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
    : null;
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
