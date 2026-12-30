import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, ToastAndroid, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { focusManager } from '@tanstack/react-query';
import { createListenerSet } from '@/domain/shared/listenerSet';
import type { UserActivityTab, UserReference } from '@/domain/forum/models';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { normalizeUserReference } from '@/domain/forum/userNavigation';
import { isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { LOGIN_WEBVIEW_ALLOWED_HOSTS, shouldOpenLoginWebViewUrl } from '@/features/account/loginWebViewNavigation';
import type { Screen } from '@/ui/navigation/types';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useAppDeepLinkNavigation, type DiscourseAuthRedirectEvent } from './useAppDeepLinkNavigation';
import { currentRecoveryRoute, navigationRef, pushTopicRoute, pushUserRoute } from './appNavigation';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { useInitialForegroundRuntime } from './useInitialForegroundRuntime';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { AppDialog } from '@/ui/controls/appDialog';

function initiallyActive() {
  return AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
}

export function useAppLifecycleRuntime() {
  const { height, width } = useWindowDimensions();
  const [appActive, setAppActive] = useState(initiallyActive);
  const [tabBarHeight, setTabBarHeight] = useState<number>();
  const onBottomTabBarLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const barHeight = nativeEvent.layout.height;
    setTabBarHeight(barHeight > 0 ? barHeight : undefined);
  }, []);
  const navigationSnapshot = useRef<{
    screen: Screen;
    routeKey: string;
    recoveryRoute: ReturnType<typeof currentRecoveryRoute>;
  }>({ screen: 'feed', routeKey: '', recoveryRoute: undefined });
  const [{ subscribe: subscribeNavigation, notify: publishNavigation }] = useState(createListenerSet);
  const [discourseAuthRedirect, setDiscourseAuthRedirect] = useState<DiscourseAuthRedirectEvent | null>(null);
  const [initialAuthDeepLinkSettled, setInitialAuthDeepLinkSettled] = useState(false);
  const handleInitialUrlRead = useCallback((hasAuthRedirect: boolean) => {
    if (!hasAuthRedirect) setInitialAuthDeepLinkSettled(true);
  }, []);
  const settleInitialAuthDeepLink = useCallback(() => {
    setInitialAuthDeepLinkSettled(true);
  }, []);
  const onNavigationReady = useAppDeepLinkNavigation(Linking, pushTopicRoute, {
    onDiscourseAuthRedirect: setDiscourseAuthRedirect,
    onInitialUrlRead: handleInitialUrlRead
  });
  const getCurrentScreen = useCallback(() => navigationSnapshot.current.screen, []);
  const getPublishedRecoveryRoute = useCallback(() => navigationSnapshot.current.recoveryRoute, []);
  const { onDestinationReady, ...initialForeground } = useInitialForegroundRuntime();

  const notify = useCallback((message: string) => {
    if (message) ToastAndroid.show(message, ToastAndroid.SHORT);
  }, []);
  const openUserRoute = useCallback(
    async (user: UserReference, initialTab?: UserActivityTab) => {
      const normalized = normalizeUserReference(user);
      if (!normalized) {
        notify('用户信息不完整');
        return 'completed' as const;
      }
      pushUserRoute(normalized, initialTab);
      return 'completed' as const;
    },
    [notify]
  );
  const onScreenChange = useCallback(
    (nextScreen: Screen, routeKey: string) => {
      const previous = navigationSnapshot.current;
      const previousScreen = previous.screen;
      const route = navigationRef.getCurrentRoute();
      if (routeKey && route?.key === routeKey) onDestinationReady(nextScreen);
      const recoveryRoute = currentRecoveryRoute();
      const previousRecoveryRoute = previous.recoveryRoute;
      const sameRecoveryRoute =
        previousRecoveryRoute?.key === recoveryRoute?.key &&
        previousRecoveryRoute?.tab === recoveryRoute?.tab &&
        previousRecoveryRoute?.reading === recoveryRoute?.reading;
      const topicDestination = route?.name === 'Topic' ? (route.params as RootStackParamList['Topic']) : undefined;
      const userDestination = route?.name === 'User' ? (route.params as RootStackParamList['User']) : undefined;
      const topic = topicDestination?.topic;
      const user = userDestination?.user;
      const fields: DiagnosticFields = {
        previousState: previousScreen,
        nextState: nextScreen,
        routeKind: route?.name === nextScreen ? 'tab' : 'stack',
        ...(topic
          ? {
              source: topic.source,
              topicRef: diagnosticRef('topic', `${topic.source}:${topic.id}`),
              hasTargetReply: topicDestination?.location?.kind === 'reply'
            }
          : user
            ? {
                source: user.source,
                userRef: diagnosticRef('user', `${user.source}:${user.id || user.username}`)
              }
            : {})
      };
      const trace = beginDiagnosticTrace('navigation', 'screen-change', fields);
      const sameRoute = previousScreen === nextScreen && previous.routeKey === routeKey;
      if (!sameRoute || !sameRecoveryRoute) {
        navigationSnapshot.current = {
          screen: nextScreen,
          routeKey,
          recoveryRoute: sameRecoveryRoute ? previousRecoveryRoute : recoveryRoute
        };
      }
      finishDiagnosticTrace(trace, sameRoute ? 'noop' : 'success', {
        ...fields,
        state: sameRoute ? 'same-screen' : 'applied'
      });
      if (!sameRoute) AppDialog.dismiss();
      if (!sameRoute || !sameRecoveryRoute) publishNavigation();
    },
    [onDestinationReady, publishNavigation]
  );

  useEffect(() => {
    const initialActive = initiallyActive();
    setAppActive(initialActive);
    recordUserInteraction();
    focusManager.setFocused(initialActive);
    const subscription = AppState.addEventListener('change', (next) => {
      const active = next === 'active';
      if (active) recordUserInteraction();
      setAppActive(active);
      focusManager.setFocused(active);
    });
    return () => {
      subscription.remove();
      focusManager.setFocused(undefined);
    };
  }, []);

  const loginNavigation = useMemo(() => {
    const allow =
      (hosts: readonly string[]) =>
      ({ url }: LoginNavigationRequest) => {
        if (shouldOpenLoginWebViewUrl(url, hosts)) return true;
        if (isHttpOrHttpsUrl(url)) openHttpUrl(url, notify);
        return false;
      };
    const hosts = LOGIN_WEBVIEW_ALLOWED_HOSTS;
    return {
      linuxdo: allow(hosts.linuxdo),
      linuxdoOAuth: allow(hosts.linuxdoOAuth),
      nodeimage: allow(hosts.nodeimage),
      nodeseek: allow(hosts.nodeseek),
      yaohuo: allow(hosts.yaohuo)
    };
  }, [notify]);

  return {
    appActive,
    discourseAuthRedirect,
    initialAuthDeepLinkSettled,
    settleInitialAuthDeepLink,
    onUserInteraction: recordUserInteraction,
    getCurrentScreen,
    getPublishedRecoveryRoute,
    height,
    ...initialForeground,
    loginNavigation,
    notify,
    onReady: onNavigationReady,
    onScreenChange,
    onBottomTabBarLayout,
    subscribeNavigation,
    tabBarHeight,
    openUserRoute,
    width
  };
}
