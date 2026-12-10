/* eslint-disable @typescript-eslint/no-require-imports -- React Navigation getComponent defers synchronous page evaluation. */
import type { ComponentProps } from 'react';
import {
  TopicComposerRouteRuntimeProvider,
  type TopicComposerRouteRuntimeValue
} from '@/features/topic-composer/TopicComposerRouteRuntime';
import { AppNavigator } from './AppNavigator';
import { FeedRoute, FeedRouteRuntimeProvider, type FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import { LibraryRouteRuntimeProvider, type LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import { MoreRouteRuntimeProvider, type MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import { SearchRouteRuntimeProvider, type SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { UserRouteRuntimeProvider, type UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';

const getLibraryRoute = () =>
  require('@/features/library/LibraryRoute')
    .LibraryRoute as typeof import('@/features/library/LibraryRoute').LibraryRoute;
const getMoreRoute = () =>
  require('@/features/more/MoreRoute').MoreRoute as typeof import('@/features/more/MoreRoute').MoreRoute;
const getSearchRoute = () =>
  require('@/features/search/SearchRoute').SearchRoute as typeof import('@/features/search/SearchRoute').SearchRoute;
const getTopicRoute = () =>
  require('@/features/topic/TopicRoute').TopicRoute as typeof import('@/features/topic/TopicRoute').TopicRoute;
const getUserRoute = () =>
  require('@/features/user/UserRoute').UserRoute as typeof import('@/features/user/UserRoute').UserRoute;
const getTopicComposerRoute = () =>
  require('@/features/topic-composer/TopicComposerRoute')
    .TopicComposerRoute as typeof import('@/features/topic-composer/TopicComposerRoute').TopicComposerRoute;
const getNotificationsRoute = () =>
  require('@/features/notifications/NotificationRoute')
    .NotificationsRoute as typeof import('@/features/notifications/NotificationRoute').NotificationsRoute;
const getReadingSettingsRoute = () =>
  require('@/features/more/ReadingSettingsRoute')
    .ReadingSettingsRoute as typeof import('@/features/more/ReadingSettingsRoute').ReadingSettingsRoute;
const getNetworkSettingsRoute = () =>
  require('@/features/more/NetworkSettingsRoute')
    .NetworkSettingsRoute as typeof import('@/features/more/NetworkSettingsRoute').NetworkSettingsRoute;
const getNodeSeekCreditsRoute = () =>
  require('@/features/more/NodeSeekCreditsRoute')
    .NodeSeekCreditsRoute as typeof import('@/features/more/NodeSeekCreditsRoute').NodeSeekCreditsRoute;
const getLinuxDoCreditRoute = () =>
  require('@/features/more/LinuxDoCreditRoute')
    .LinuxDoCreditRoute as typeof import('@/features/more/LinuxDoCreditRoute').LinuxDoCreditRoute;
const getNotificationDetailRoute = () =>
  require('@/features/notifications/NotificationDetailRoute')
    .NotificationDetailRoute as typeof import('@/features/notifications/NotificationDetailRoute').NotificationDetailRoute;
const getNotificationSettingsRoute = () =>
  require('@/features/notifications/NotificationSettingsRoute')
    .NotificationSettingsRoute as typeof import('@/features/notifications/NotificationSettingsRoute').NotificationSettingsRoute;

type NavigatorProps = ComponentProps<typeof AppNavigator>;

export function AppRoutes({
  topicComposerRouteRuntime,
  feedRouteRuntime,
  libraryRouteRuntime,
  moreBadgeState,
  moreRouteRuntime,
  notificationRouteRuntime,
  navigationTheme,
  searchRouteRuntime,
  styles,
  theme,
  topicRouteRuntime,
  userRouteRuntime,
  onReady,
  onScreenChange,
  onBottomTabBarLayout
}: {
  topicComposerRouteRuntime: TopicComposerRouteRuntimeValue;
  feedRouteRuntime: FeedRouteRuntimeValue;
  libraryRouteRuntime: LibraryRouteRuntimeValue;
  moreBadgeState: NavigatorProps['moreBadgeState'];
  moreRouteRuntime: MoreRouteRuntimeValue;
  notificationRouteRuntime: NotificationRouteRuntimeValue;
  navigationTheme: NavigatorProps['navigationTheme'];
  searchRouteRuntime: SearchRouteRuntimeValue;
  styles: NavigatorProps['styles'];
  theme: NavigatorProps['theme'];
  topicRouteRuntime: TopicRouteRuntimeValue;
  userRouteRuntime: UserRouteRuntimeValue;
  onReady: NavigatorProps['onReady'];
  onScreenChange: NavigatorProps['onScreenChange'];
  onBottomTabBarLayout?: NavigatorProps['onBottomTabBarLayout'];
}) {
  return (
    <TopicComposerRouteRuntimeProvider value={topicComposerRouteRuntime}>
      <TopicRouteRuntimeProvider value={topicRouteRuntime}>
        <UserRouteRuntimeProvider value={userRouteRuntime}>
          <FeedRouteRuntimeProvider value={feedRouteRuntime}>
            <SearchRouteRuntimeProvider value={searchRouteRuntime}>
              <LibraryRouteRuntimeProvider value={libraryRouteRuntime}>
                <MoreRouteRuntimeProvider value={moreRouteRuntime}>
                  <NotificationRouteRuntimeProvider value={notificationRouteRuntime}>
                    <AppNavigator
                      moreBadgeState={moreBadgeState}
                      navigationTheme={navigationTheme}
                      FeedRouteComponent={FeedRoute}
                      getLibraryRoute={getLibraryRoute}
                      getMoreRoute={getMoreRoute}
                      getNotificationDetailRoute={getNotificationDetailRoute}
                      getNotificationSettingsRoute={getNotificationSettingsRoute}
                      getNotificationsRoute={getNotificationsRoute}
                      getReadingSettingsRoute={getReadingSettingsRoute}
                      getNetworkSettingsRoute={getNetworkSettingsRoute}
                      getNodeSeekCreditsRoute={getNodeSeekCreditsRoute}
                      getLinuxDoCreditRoute={getLinuxDoCreditRoute}
                      getSearchRoute={getSearchRoute}
                      getTopicRoute={getTopicRoute}
                      getTopicComposerRoute={getTopicComposerRoute}
                      getUserRoute={getUserRoute}
                      styles={styles}
                      theme={theme}
                      onReady={onReady}
                      onScreenChange={onScreenChange}
                      onBottomTabBarLayout={onBottomTabBarLayout}
                    />
                  </NotificationRouteRuntimeProvider>
                </MoreRouteRuntimeProvider>
              </LibraryRouteRuntimeProvider>
            </SearchRouteRuntimeProvider>
          </FeedRouteRuntimeProvider>
        </UserRouteRuntimeProvider>
      </TopicRouteRuntimeProvider>
    </TopicComposerRouteRuntimeProvider>
  );
}
