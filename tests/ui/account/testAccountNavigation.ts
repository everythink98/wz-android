import type { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { focusManager } from '@tanstack/react-query';
import { act } from '@testing-library/react-native';

export async function backgroundRoundTrip() {
  await act(async () => {
    try {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    } finally {
      focusManager.setFocused(undefined);
    }
  });
}

export function accountRoute(initial: string) {
  const { subscribe, notify } = createListenerSet();
  const makeRoute = (key: string) => ({ key, tab: key === 'more', reading: false });
  let current = makeRoute(initial);
  const getRoute = () => current;
  return {
    recoveryNavigation: { getRoute, getPublishedRoute: getRoute, hasRoute: () => true, subscribe },
    isAccountCenterFocused: () => current.key === 'more',
    visit(key: string) {
      current = makeRoute(key);
      notify();
    }
  };
}

export const testAccountNavigation = {
  discourseAuthRedirect: null,
  onInitialAuthDeepLinkSettled: () => undefined,
  isAccountCenterFocused: () => true,
  recoveryNavigation: {
    getRoute: () => undefined,
    getPublishedRoute: () => undefined,
    hasRoute: () => false,
    subscribe: () => () => undefined
  }
} satisfies Pick<
  Parameters<typeof useAccountRuntime>[0],
  'discourseAuthRedirect' | 'onInitialAuthDeepLinkSettled' | 'isAccountCenterFocused' | 'recoveryNavigation'
>;
