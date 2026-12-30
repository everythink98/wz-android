import { useCallback, useMemo } from 'react';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { Topic, UserDetails } from '@/domain/forum/models';
import { nodeSeekProfileConversation } from '@/domain/notifications/conversations';

import { isUserFollowed } from '@/domain/reader/readerData';

import { openHttpUrl } from '@/ui/navigation/openHttpUrl';

import { ContentSourceDisabledState } from '@/ui/controls/FeedbackStates';
import { useYaohuoReadRestore } from '@/ui/yaohuoReadAccess';
import { dispatchTopicRoute, goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { UserScreen } from './UserScreen';
import { useUserController } from './useUserController';
import { useUserRouteRuntime, type UserRouteRuntimeValue } from './UserRouteRuntime';

type UserRouteProps = NativeStackScreenProps<RootStackParamList, 'User'>;

export function UserRoute({ navigation, route }: UserRouteProps) {
  const runtime = useUserRouteRuntime();
  const user = route.params.user;
  const sourceEnabled = runtime.enabledSources.includes(user.source);
  if (!sourceEnabled) {
    return <ContentSourceDisabledState source={user.source} navigation={navigation} />;
  }
  return <EnabledUserRoute navigation={navigation} route={route} runtime={runtime} />;
}

function EnabledUserRoute({ navigation, route, runtime }: UserRouteProps & { runtime: UserRouteRuntimeValue }) {
  const active = useIsFocused();
  useYaohuoReadRestore(
    active && route.params.user.source === 'yaohuo' && !!runtime.account.yaohuoSession?.restoredAccountPending,
    runtime.account.reconcileAccountStatus
  );
  const controller = useUserController({
    active,
    notify: runtime.notify,
    onRetryIdentityStatus: runtime.account.reconcileAccountStatus,
    readerData: runtime.reader.data,
    openLogin: runtime.account.openLogin,
    requestReadVerification: runtime.account.requestReadVerification,
    showYaohuoLogin: runtime.account.showYaohuoLogin,
    readGateway: runtime.account.readGateway,
    user: route.params.user
  });
  const openExternalUrl = useCallback(
    (url: string) => {
      if (navigation.isFocused()) openHttpUrl(url, runtime.notify);
    },
    [navigation, runtime.notify]
  );
  const toggleUserFollow = useCallback(
    (user: UserDetails) => {
      if (!navigation.isFocused()) return;
      runtime.reader.commit({
        type: 'follow',
        user,
        enabled: !isUserFollowed(runtime.reader.dataRef.current, user),
        at: new Date().toISOString()
      });
    },
    [navigation, runtime.reader]
  );
  const openTopic = useCallback(
    (topic: Topic) => {
      if (navigation.isFocused()) dispatchTopicRoute(() => navigation.push('Topic', { topic }));
    },
    [navigation]
  );
  const profile = controller.userProfile;
  const conversation = useMemo(
    () => nodeSeekProfileConversation(profile, runtime.nodeSeekMessaging.identityKey),
    [profile, runtime.nodeSeekMessaging.identityKey]
  );
  const openPrivateMessage = useCallback(() => {
    if (!navigation.isFocused() || !conversation) return;
    const { identityKey, available } = runtime.nodeSeekMessaging;
    if (!available || !identityKey) {
      runtime.account.openLogin('nodeseek', '登录 NodeSeek 后可发送私信');
      return;
    }
    navigation.push('NotificationDetail', { identityKey, notification: conversation });
  }, [conversation, navigation, runtime.account, runtime.nodeSeekMessaging]);

  return (
    <UserScreen
      active={active}
      initialTab={route.params.initialTab}
      busy={controller.userBusy}
      error={controller.userError || null}
      activity={controller.activity}
      onRetryProfile={controller.retryUserProfile}
      followed={controller.currentUserFollowed}
      profile={controller.userProfile}
      requestedUser={controller.selectedUser}
      topicStateIndex={runtime.topicStateIndex}
      onBack={() => goBackFromFocusedRoute(navigation)}
      onLoadMoreActivity={controller.loadMoreActivity}
      onOpenOriginal={openExternalUrl}
      onOpenTopic={openTopic}
      onPrivateMessage={conversation ? openPrivateMessage : undefined}
      onRefresh={() => void controller.refreshUser()}
      onToggleFollow={toggleUserFollow}
    />
  );
}
