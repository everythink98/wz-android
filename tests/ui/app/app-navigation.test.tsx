import {
  currentAppRoute,
  isNativeStackScreen,
  navigationRef,
  openLibraryRoute,
  openNotificationsRoute
} from '@/app/appNavigation';
import type { StoreStackParams } from '@/features/store/StoreContext';
import type { MainTabParamList } from '@/ui/navigation/appRouteTypes';
import type { Screen } from '@/ui/navigation/types';

type CurrentRoute = NonNullable<ReturnType<typeof navigationRef.getCurrentRoute>>;
type ActiveRouteName = CurrentRoute['name'] | keyof StoreStackParams;
const currentRouteReader: { getCurrentRoute(): { name: ActiveRouteName; key: string } | undefined } = navigationRef;

const tabs = {
  feed: 'feed',
  search: 'search',
  notifications: 'notifications',
  more: 'more'
} satisfies Record<keyof MainTabParamList, Screen>;
const routeScreens = {
  ...tabs,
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

  it.each(Object.keys(routeScreens) as ActiveRouteName[])('maps %s to its recovery key and Back owner', (name) => {
    const screen = routeScreens[name];
    jest.spyOn(navigationRef, 'isReady').mockReturnValue(true);
    jest.spyOn(currentRouteReader, 'getCurrentRoute').mockReturnValue({ name, key: 'route-key' });
    const tab = Object.hasOwn(tabs, name);
    const routes = [{ key: 'tabs', name: 'MainTabs' }];
    if (!tab) routes.push({ key: 'route-key', name: name === 'StorePage' ? 'LinuxDoStore' : name });
    jest.spyOn(navigationRef, 'getRootState').mockReturnValue({
      type: 'stack',
      stale: false,
      key: 'root',
      index: routes.length - 1,
      routes,
      routeNames: routes.map((route) => route.name)
    });
    expect(currentAppRoute()).toMatchObject({
      screen,
      routeKey: name === 'ReadingSettings' ? '' : 'route-key',
      recoveryRoute: { key: 'route-key', tab, reading: false }
    });
    expect(isNativeStackScreen()).toBe(!tab);
  });

  it('leaves Back to the system and defers page changes until navigation is ready', () => {
    const ready = jest.spyOn(navigationRef, 'isReady').mockReturnValue(false);
    const currentRoute = jest.spyOn(currentRouteReader, 'getCurrentRoute');
    expect(currentAppRoute()).toMatchObject({ screen: 'feed', routeKey: '', recoveryRoute: undefined });
    expect(currentRoute).not.toHaveBeenCalled();
    const root = jest.spyOn(navigationRef, 'getRootState');
    const navigate = jest.spyOn(navigationRef, 'navigate').mockImplementation(() => undefined);
    expect(isNativeStackScreen()).toBe(false);
    const dispatch = jest.spyOn(navigationRef, 'dispatch').mockImplementation(() => undefined);
    expect(openLibraryRoute('history')).toBe(false);
    expect(openNotificationsRoute('linuxdo', 'tap')).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(root).not.toHaveBeenCalled();
    ready.mockReturnValue(true);
    root.mockReturnValue(undefined);
    expect(isNativeStackScreen()).toBe(false);
  });
});
