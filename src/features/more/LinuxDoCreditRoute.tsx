import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ContentSourceDisabledState, AccountUnavailableState } from '@/ui/controls/FeedbackStates';
import { useMoreRouteRuntime } from './MoreRouteRuntime';
import { useLinuxDoCredit } from './useLinuxDoCredit';
import { LinuxDoCreditScreen } from './LinuxDoCreditScreen';

export function LinuxDoCreditRoute({ navigation, route }: NativeStackScreenProps<RootStackParamList, 'LinuxDoCredit'>) {
  const runtime = useMoreRouteRuntime();
  const focused = useIsFocused();
  const session = runtime.account.read.sessions.linuxdo;
  const enabled = runtime.account.enabledSessionSources.includes('linuxdo');
  const sameIdentity = session.identityTrust === 'confirmed' && session.currentUser?.id === route.params.userId;
  const controller = useLinuxDoCredit({
    active: focused && runtime.account.active && enabled && sameIdentity && session.hasConfirmedAccount,
    gateway: runtime.account.read.gateway,
    plan: runtime.account.read.gateway.getReadPlan('linuxdo', 'account-data'),
    user: sameIdentity ? session.currentUser : undefined,
    center: runtime.account.center,
    originIsFocused: navigation.isFocused,
    transactions: true
  });
  if (!enabled) return <ContentSourceDisabledState source="linuxdo" navigation={navigation} />;
  if (!sameIdentity) return <AccountUnavailableState navigation={navigation} />;
  return (
    <LinuxDoCreditScreen
      account={controller.account}
      entries={controller.entries}
      busy={controller.busy}
      refreshing={controller.refreshing}
      loaded={controller.loaded}
      hasMore={controller.hasMore}
      nextPageFailed={controller.nextPageFailed}
      error={controller.error}
      forumVerificationRequired={controller.forumVerificationRequired}
      onLoadMore={controller.loadMore}
      onRefresh={() => void controller.refresh()}
      onConnect={controller.connect}
    />
  );
}
