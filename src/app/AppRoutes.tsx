/* eslint-disable @typescript-eslint/no-require-imports -- React Navigation getComponent defers synchronous page evaluation. */
import type { ComponentProps } from 'react';
import {
  TopicComposerRouteRuntimeProvider,
  type TopicComposerRouteRuntimeValue
} from '@/features/topic-composer/TopicComposerRouteRuntime';
import { StoreRouteRuntimeProvider, type StoreRouteRuntimeValue } from '@/features/store/StoreRouteRuntime';
import { AppNavigator, type RouteLoaders } from './AppNavigator';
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

export const routeLoaders: RouteLoaders = {
  Library: () =>
    require('@/features/library/LibraryRoute')
      .LibraryRoute as typeof import('@/features/library/LibraryRoute').LibraryRoute,
  more: () => require('@/features/more/MoreRoute').MoreRoute as typeof import('@/features/more/MoreRoute').MoreRoute,
  search: () =>
    require('@/features/search/SearchRoute').SearchRoute as typeof import('@/features/search/SearchRoute').SearchRoute,
  Topic: () =>
    require('@/features/topic/TopicRoute').TopicRoute as typeof import('@/features/topic/TopicRoute').TopicRoute,
  User: () => require('@/features/user/UserRoute').UserRoute as typeof import('@/features/user/UserRoute').UserRoute,
  TopicComposer: () =>
    require('@/features/topic-composer/TopicComposerRoute')
      .TopicComposerRoute as typeof import('@/features/topic-composer/TopicComposerRoute').TopicComposerRoute,
  notifications: () =>
    require('@/features/notifications/NotificationRoute')
      .NotificationsRoute as typeof import('@/features/notifications/NotificationRoute').NotificationsRoute,
  ReadingSettings: () =>
    require('@/features/more/ReadingSettingsRoute')
      .ReadingSettingsRoute as typeof import('@/features/more/ReadingSettingsRoute').ReadingSettingsRoute,
  NetworkSettings: () =>
    require('@/features/more/NetworkSettingsRoute')
      .NetworkSettingsRoute as typeof import('@/features/more/NetworkSettingsRoute').NetworkSettingsRoute,
  NodeSeekCredits: () =>
    require('@/features/more/NodeSeekCreditsRoute')
      .NodeSeekCreditsRoute as typeof import('@/features/more/NodeSeekCreditsRoute').NodeSeekCreditsRoute,
  LinuxDoStore: () =>
    require('@/features/store/StoreRoute').StoreRoute as typeof import('@/features/store/StoreRoute').StoreRoute,
  LinuxDoCredit: () =>
    require('@/features/more/LinuxDoCreditRoute')
      .LinuxDoCreditRoute as typeof import('@/features/more/LinuxDoCreditRoute').LinuxDoCreditRoute,
  NotificationDetail: () =>
    require('@/features/notifications/NotificationDetailRoute')
      .NotificationDetailRoute as typeof import('@/features/notifications/NotificationDetailRoute').NotificationDetailRoute,
  NotificationSettings: () =>
    require('@/features/notifications/NotificationSettingsRoute')
      .NotificationSettingsRoute as typeof import('@/features/notifications/NotificationSettingsRoute').NotificationSettingsRoute
};

type NavigatorProps = Pick<
  ComponentProps<typeof AppNavigator>,
  | 'hasUpdateBadge'
  | 'hasUnreadNotifications'
  | 'navigationTheme'
  | 'styles'
  | 'theme'
  | 'onReady'
  | 'onScreenChange'
  | 'onBottomTabBarLayout'
>;

export function AppRoutes({
  topicComposerRouteRuntime,
  feedRouteRuntime,
  libraryRouteRuntime,
  storeRouteRuntime,
  moreRouteRuntime,
  notificationRouteRuntime,
  searchRouteRuntime,
  topicRouteRuntime,
  userRouteRuntime,
  ...navigator
}: NavigatorProps & {
  topicComposerRouteRuntime: TopicComposerRouteRuntimeValue;
  feedRouteRuntime: FeedRouteRuntimeValue;
  libraryRouteRuntime: LibraryRouteRuntimeValue;
  storeRouteRuntime: StoreRouteRuntimeValue;
  moreRouteRuntime: MoreRouteRuntimeValue;
  notificationRouteRuntime: NotificationRouteRuntimeValue;
  searchRouteRuntime: SearchRouteRuntimeValue;
  topicRouteRuntime: TopicRouteRuntimeValue;
  userRouteRuntime: UserRouteRuntimeValue;
}) {
  return (
    <TopicComposerRouteRuntimeProvider value={topicComposerRouteRuntime}>
      <TopicRouteRuntimeProvider value={topicRouteRuntime}>
        <UserRouteRuntimeProvider value={userRouteRuntime}>
          <FeedRouteRuntimeProvider value={feedRouteRuntime}>
            <SearchRouteRuntimeProvider value={searchRouteRuntime}>
              <LibraryRouteRuntimeProvider value={libraryRouteRuntime}>
                <MoreRouteRuntimeProvider value={moreRouteRuntime}>
                  <StoreRouteRuntimeProvider value={storeRouteRuntime}>
                    <NotificationRouteRuntimeProvider value={notificationRouteRuntime}>
                      <AppNavigator
                        {...navigator}
                        notificationOpen={notificationRouteRuntime.notificationOpen}
                        FeedRouteComponent={FeedRoute}
                        loaders={routeLoaders}
                      />
                    </NotificationRouteRuntimeProvider>
                  </StoreRouteRuntimeProvider>
                </MoreRouteRuntimeProvider>
              </LibraryRouteRuntimeProvider>
            </SearchRouteRuntimeProvider>
          </FeedRouteRuntimeProvider>
        </UserRouteRuntimeProvider>
      </TopicRouteRuntimeProvider>
    </TopicComposerRouteRuntimeProvider>
  );
}
