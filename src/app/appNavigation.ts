import {
  createNavigationContainerRef,
  StackActions,
  type NavigationState,
  type PartialState
} from '@react-navigation/native';
import type { UserActivityTab, UserReference } from '@/domain/forum/models';
import type { LibraryTab } from '@/domain/forum/feed';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { Screen } from '@/ui/navigation/types';
import { dispatchTopicRoute, notificationOpenAction } from '@/ui/navigation/appRouteActions';

export const navigationRef = createNavigationContainerRef<RootStackParamList>();

const tabs = { feed: 'feed', search: 'search', more: 'more', notifications: 'notifications' } as const satisfies Record<
  keyof MainTabParamList,
  Screen
>;
const screens = {
  ...tabs,
  MainTabs: 'feed',
  Library: 'library',
  User: 'user',
  Topic: 'topic',
  TopicComposer: 'topic',
  ReadingSettings: 'topic',
  NotificationDetail: 'notifications',
  NotificationSettings: 'notifications',
  NetworkSettings: 'more',
  NodeSeekCredits: 'more',
  LinuxDoStore: 'more',
  StorePage: 'more',
  LinuxDoCredit: 'more'
} as const satisfies Record<keyof RootStackParamList | keyof MainTabParamList | 'StorePage', Screen>;

const focused = () => (navigationRef.isReady() ? navigationRef.getCurrentRoute() : undefined);

export function currentAppRoute() {
  const route = focused();
  return {
    screen: route ? (screens[route.name] ?? 'feed') : 'feed',
    routeKey: route && route.name !== 'ReadingSettings' ? route.key : ''
  };
}

export function currentRecoveryRoute() {
  const route = focused();
  if (!route) return;
  return {
    key: route.key,
    tab: Object.hasOwn(tabs, route.name),
    reading: route.name === 'Topic' && route.params?.topic?.source === 'linuxdo'
  };
}

function* keys(state?: NavigationState | PartialState<NavigationState>): Generator<string> {
  for (const route of state?.routes ?? []) {
    if (route.key) yield route.key;
    if (route.state) yield* keys(route.state);
  }
}

export function appRouteKeys() {
  return new Set(keys(navigationRef.getRootState()));
}

export function hasAppRoute(key: string) {
  for (const current of keys(navigationRef.getRootState())) if (current === key) return true;
  return false;
}
export function isAccountCenterFocused() {
  return focused()?.name === 'more';
}

export function isNativeStackScreen() {
  if (!navigationRef.isReady()) return false;
  const root = navigationRef.getRootState();
  const active = root?.routes[root.index];
  return !!active && active.name !== 'MainTabs';
}

function whenReady(open: () => void) {
  if (!navigationRef.isReady()) return false;
  open();
  return true;
}

export function navigateMainTab(screen: keyof MainTabParamList) {
  whenReady(() => navigationRef.dispatch(StackActions.popTo('MainTabs', { screen })));
}

export function openNotificationsRoute(source: NotificationSource, openReceiptId: string) {
  return whenReady(() => navigationRef.dispatch(notificationOpenAction({ source, openReceiptId })));
}

export function openLibraryRoute(initialTab: LibraryTab = 'favorites') {
  return whenReady(() => navigationRef.navigate('Library', { initialTab }));
}

function push<Name extends keyof RootStackParamList>(name: Name, params: RootStackParamList[Name]) {
  return whenReady(() => {
    const dispatch = () => navigationRef.dispatch(StackActions.push(name, params));
    if (name === 'Topic') dispatchTopicRoute(dispatch);
    else dispatch();
  });
}

export const pushTopicRoute = (destination: RootStackParamList['Topic']) => push('Topic', destination);
export const pushUserRoute = (user: UserReference, initialTab?: UserActivityTab) =>
  push('User', initialTab ? { user, initialTab } : { user });
export const openNodeSeekCreditsRoute = (destination: RootStackParamList['NodeSeekCredits']) =>
  push('NodeSeekCredits', destination);
export const openLinuxDoCreditRoute = (destination: RootStackParamList['LinuxDoCredit']) =>
  push('LinuxDoCredit', destination);
export function openLinuxDoStoreRoute() {
  push('LinuxDoStore', { kind: 'catalog' });
}
