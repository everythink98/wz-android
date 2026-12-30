import { createContext, useMemo } from 'react';
import type { MainTabParamList, NotificationOpenGuard } from './appRouteTypes';
import type { Topic } from '@/domain/forum/models';
import { isRecord } from '@/domain/shared/record';
import {
  CommonActions,
  StackActions,
  type NavigationAction,
  type NavigationHelpers,
  type ParamListBase
} from '@react-navigation/native';

export type FocusedRouteNavigation = Pick<NavigationHelpers<ParamListBase>, 'isFocused' | 'dispatch'>;

export const NotificationOpenGuardContext = createContext<NotificationOpenGuard | null>(null);

export function notificationOpenAction(params: Required<NonNullable<MainTabParamList['notifications']>>) {
  return StackActions.popTo('MainTabs', { screen: 'notifications', params });
}

export function notificationOpenReceipt({ type, payload }: NavigationAction) {
  if (type !== 'POP_TO' || !isRecord(payload) || payload.name !== 'MainTabs') return;
  const target = payload.params;
  if (!isRecord(target) || target.screen !== 'notifications' || !isRecord(target.params)) return;
  const receipt = target.params.openReceiptId;
  return typeof receipt === 'string' && receipt ? receipt : undefined;
}

export function dispatchFocusedRoute(navigation: FocusedRouteNavigation, action: NavigationAction) {
  if (navigation.isFocused()) navigation.dispatch(action);
}

let topicRouteDispatch: ((dispatch: () => void) => void) | undefined;

export function installTopicRouteDispatch(handler: NonNullable<typeof topicRouteDispatch>) {
  topicRouteDispatch = handler;
  return () => {
    if (topicRouteDispatch === handler) topicRouteDispatch = undefined;
  };
}

export function dispatchTopicRoute(dispatch: () => void) {
  if (topicRouteDispatch) topicRouteDispatch(dispatch);
  else dispatch();
}

export function goBackFromFocusedRoute(navigation: FocusedRouteNavigation) {
  dispatchFocusedRoute(navigation, CommonActions.goBack());
}

export function openContentSourceSettings(navigation: FocusedRouteNavigation) {
  dispatchFocusedRoute(
    navigation,
    StackActions.popTo('MainTabs', { screen: 'more', params: { intent: 'manage-content-sources' } })
  );
}

export function useTopicListNavigation(navigation: FocusedRouteNavigation) {
  return useMemo(
    () => ({
      openTopic: (topic: Topic) =>
        dispatchTopicRoute(() => dispatchFocusedRoute(navigation, StackActions.push('Topic', { topic }))),
      manageContentSources: () => openContentSourceSettings(navigation)
    }),
    [navigation]
  );
}
