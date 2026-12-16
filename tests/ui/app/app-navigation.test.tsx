import { currentAppRoute, navigationRef } from '@/app/appNavigation';
import type { StoreStackParams } from '@/features/store/StoreContext';
import type { Screen } from '@/ui/navigation/types';

type CurrentRoute = NonNullable<ReturnType<typeof navigationRef.getCurrentRoute>>;
type ActiveRouteName = CurrentRoute['name'] | keyof StoreStackParams;
const currentRouteReader: { getCurrentRoute(): { name: ActiveRouteName; key: string } | undefined } = navigationRef;

const routeScreens = {
  feed: 'feed',
  search: 'search',
  notifications: 'notifications',
  more: 'more',
  Topic: 'topic',
  ReadingSettings: 'topic',
  TopicComposer: 'topic',
  User: 'user',
  Library: 'library',
  NotificationDetail: 'notifications',
  NotificationSettings: 'notifications',
  NodeSeekCredits: 'more',
  LinuxDoStore: 'more',
  StorePage: 'more',
  LinuxDoCredit: 'more',
  NetworkSettings: 'more'
} satisfies Record<ActiveRouteName, Screen>;

describe('current app route', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(Object.keys(routeScreens) as ActiveRouteName[])('maps %s with the expected recovery key', (name) => {
    const screen = routeScreens[name];
    jest.spyOn(navigationRef, 'isReady').mockReturnValue(true);
    jest.spyOn(currentRouteReader, 'getCurrentRoute').mockReturnValue({ name, key: 'route-key' });
    expect(currentAppRoute()).toEqual({ screen, routeKey: name === 'ReadingSettings' ? '' : 'route-key' });
  });

  it('reports the feed before navigation is ready', () => {
    jest.spyOn(navigationRef, 'isReady').mockReturnValue(false);
    const currentRoute = jest.spyOn(currentRouteReader, 'getCurrentRoute');
    expect(currentAppRoute()).toEqual({ screen: 'feed', routeKey: '' });
    expect(currentRoute).not.toHaveBeenCalled();
  });
});
