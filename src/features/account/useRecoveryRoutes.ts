import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { LinuxDoVerificationRequest } from '@/forum/readRecovery';
import type { useLinuxDoOperation } from './linuxDoOperation';
import { recoveryStatus } from './linuxDoReadRecovery';
import type { useVerificationController } from './useVerificationController';

type RecoveryRoute = { key: string; tab: boolean; reading: boolean };
export type RecoveryNavigation = {
  // One published object per visit. Focus can change before navigation publishes that object.
  getPublishedRoute: () => RecoveryRoute | undefined;
  getRoute: () => RecoveryRoute | undefined;
  hasRoute: (key: string) => boolean;
  subscribe: (listener: () => void) => () => void;
  tabBarHeight?: number;
};

const noSubscription = () => () => {};

export function useRecoveryRoutes(
  navigation: RecoveryNavigation,
  isAccountCenterFocused: () => boolean,
  { recoveryPanel, pendingReading }: Pick<ReturnType<typeof useLinuxDoOperation>, 'recoveryPanel' | 'pendingReading'>,
  loginOpen: boolean
) {
  const { getPublishedRoute, getRoute, subscribe, tabBarHeight } = navigation;
  const { routeKey } = recoveryPanel;
  const watching = !!(routeKey || pendingReading);
  const published = useSyncExternalStore(watching ? subscribe : noSubscription, () =>
    watching ? getPublishedRoute() : undefined
  );
  const inlineRecovery = routeKey
    ? {
        presented: published?.key === routeKey && (!published.tab || tabBarHeight !== undefined),
        bottom: published?.tab ? tabBarHeight : undefined
      }
    : undefined;
  const recovering = recoveryPanel.phase !== 'idle';
  const open = loginOpen || recovering;

  // Timings belong to a single reading visit, even if the same route is on top again.
  function getReadingOrigin() {
    const visit = getPublishedRoute();
    const focused = getRoute();
    return visit?.reading && focused?.reading && visit.key === focused.key ? visit : null;
  }
  const isRecoveryRouteFocused = useCallback((key: string) => getRoute()?.key === key, [getRoute]);
  const captureVerificationOrigin = useCallback(() => {
    const visit = getPublishedRoute();
    const key = getRoute()?.key;
    return () => visit === getPublishedRoute() && (key ? isRecoveryRouteFocused(key) : isAccountCenterFocused());
  }, [getPublishedRoute, getRoute, isAccountCenterFocused, isRecoveryRouteFocused]);

  return {
    recovering,
    open,
    visible: open && (!inlineRecovery || inlineRecovery.presented),
    inlineRecovery,
    getReadingOrigin,
    isRecoveryRouteFocused,
    captureVerificationOrigin,
    navigation,
    isAccountCenterFocused,
    recoveryPanel,
    published
  };
}

export function useRoutedVerification(
  {
    navigation,
    isAccountCenterFocused,
    recoveryPanel,
    published,
    inlineRecovery
  }: ReturnType<typeof useRecoveryRoutes>,
  {
    showLinuxDoVerification,
    tryLinuxDoPostChallengeCheck,
    closeLinuxDoPanel
  }: Pick<
    ReturnType<typeof useVerificationController>,
    'showLinuxDoVerification' | 'tryLinuxDoPostChallengeCheck' | 'closeLinuxDoPanel'
  >
) {
  const { getRoute, getPublishedRoute, hasRoute } = navigation;
  const { routeKey, results } = recoveryPanel;
  useEffect(() => {
    if (inlineRecovery?.presented) tryLinuxDoPostChallengeCheck();
  }, [inlineRecovery?.presented, routeKey, tryLinuxDoPostChallengeCheck]);
  useEffect(() => {
    if (!routeKey || published?.key === routeKey) return;
    // Only a page read can survive a visit change while its page is still on the stack.
    if (hasRoute(routeKey) === false || !recoveryStatus(results).hasPage) closeLinuxDoPanel(true, 'navigation-away');
  }, [closeLinuxDoPanel, hasRoute, results, routeKey, published]);

  return useCallback(
    (message?: string, request?: LinuxDoVerificationRequest) => {
      const route = request ? getRoute() : undefined;
      const publishedKey = getPublishedRoute()?.key;
      if (route && publishedKey && publishedKey !== route.key) return Promise.resolve(false);
      return showLinuxDoVerification(message, request, route && !isAccountCenterFocused() ? route.key : undefined);
    },
    [getPublishedRoute, getRoute, isAccountCenterFocused, showLinuxDoVerification]
  );
}
