import type { useAccountRuntime } from '@/features/account/useAccountRuntime';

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
