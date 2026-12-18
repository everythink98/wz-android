import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as WebBrowser from 'expo-web-browser';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useIsFocused, usePreventRemove, StackActions, type NavigationAction } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { Topic } from '@/domain/forum/models';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import {
  dispatchFocusedRoute,
  goBackFromFocusedRoute,
  openContentSourceSettings
} from '@/ui/navigation/appRouteActions';
import { useTopicComposerRouteRuntime } from './TopicComposerRouteRuntime';
import { useTopicComposerController } from './useTopicComposerController';
import { TopicComposerScreen } from './TopicComposerScreen';
import { YaohuoTopicOperationSheet } from '@/ui/controls/YaohuoTopicOperationSheet';
import { yaohuoTopicOperationHandler } from '@/sources/topicActionGateway';
import { useQueryClient } from '@tanstack/react-query';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import { siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import { refreshEditedTopic } from './refreshEditedTopic';
import { discardYaohuoUserTopics } from '@/platform/query/topicWriteCache';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export function TopicComposerRoute({ route, navigation }: NativeStackScreenProps<RootStackParamList, 'TopicComposer'>) {
  const runtime = useTopicComposerRouteRuntime();
  const queryClient = useQueryClient();
  const runtimeRef = useCommittedRef(runtime);
  const focused = useIsFocused();
  const leaveOwner = useRef({});
  const getTopRouteKey = useCallback(() => {
    const state = navigation.getState();
    return state.routes[state.index]?.key;
  }, [navigation]);
  useLayoutEffect(() => {
    let top = getTopRouteKey();
    const unsubscribe = navigation.addListener('state', ({ data: { state } }) => {
      const next = state.routes[state.index]?.key;
      if (next !== top) {
        top = next;
        leaveOwner.current = {};
      }
    });
    return () => {
      leaveOwner.current = {};
      unsubscribe();
    };
  }, [getTopRouteKey, navigation]);
  const [entered, setEntered] = useState(() => navigation.getState().routes[0]?.key === route.key);
  useEffect(
    () =>
      navigation.addListener('transitionEnd', ({ data }) => {
        if (!data.closing && navigation.isFocused()) setEntered(true);
      }),
    [navigation]
  );
  const [exitAction, setExitAction] = useState<{ action: NavigationAction; owner: object } | null>(null);
  const scheduleExit = useCallback(
    (action: NavigationAction) => {
      if (navigation.isFocused() && getTopRouteKey() === route.key)
        setExitAction({ action, owner: leaveOwner.current });
    },
    [getTopRouteKey, navigation, route.key]
  );
  const posted = useCallback((topic: Topic) => scheduleExit(StackActions.replace('Topic', { topic })), [scheduleExit]);
  const accepted = useCallback(() => scheduleExit(StackActions.pop()), [scheduleExit]);
  const edited = useCallback(
    (source: TopicCreationSource, topicId: string) => {
      refreshEditedTopic(queryClient, () => runtimeRef.current, source, topicId);
      scheduleExit(StackActions.pop());
    },
    [queryClient, runtimeRef, scheduleExit]
  );
  const controller = useTopicComposerController({
    runtime,
    intent: route.params,
    active: focused,
    isRouteFocused: navigation.isFocused,
    onPosted: posted,
    onAccepted: accepted,
    onEdited: edited
  });
  usePreventRemove(!exitAction || exitAction.owner !== leaveOwner.current || !focused, ({ data }) => {
    const origin = getTopRouteKey();
    const owner = leaveOwner.current;
    void controller.leave().then((allow) => {
      if (!allow || leaveOwner.current !== owner || getTopRouteKey() !== origin) return;
      if (origin === route.key) dispatchFocusedRoute(navigation, data.action);
      else navigation.dispatch(data.action);
    });
  });
  useEffect(() => {
    if (!exitAction) return;
    if (exitAction.owner !== leaveOwner.current || getTopRouteKey() !== route.key || !navigation.isFocused()) {
      setExitAction(null);
      return;
    }
    navigation.dispatch({ ...exitAction.action, source: route.key, target: navigation.getState().key });
  }, [exitAction, getTopRouteKey, navigation, route.key]);
  let verification = null;
  if (
    focused &&
    controller.editPasswordPage &&
    runtime.sessions.yaohuo.currentUser &&
    runtime.sessions.yaohuo.canWrite &&
    runtime.enabledSources.includes('yaohuo')
  ) {
    const target = { kind: 'edit' as const, page: controller.editPasswordPage };
    verification = (
      <YaohuoTopicOperationSheet
        key={JSON.stringify([target.page, runtime.sessionEpochs.yaohuo, runtime.sessions.yaohuo.currentUser.id])}
        target={target}
        onSubmit={yaohuoTopicOperationHandler(target, runtime.sessions.yaohuo.currentUser.id, runtime, runtime)}
        onClose={controller.dismissEditPassword ?? accepted}
        onComplete={(result) => {
          if (typeof result === 'object' && result.kind === 'verified-edit') controller.resumeEditRead(result.context);
        }}
      />
    );
    if (!controller.dismissEditPassword) return verification;
  }
  return (
    <>
      <TopicComposerScreen
        active={focused}
        routeFocus={navigation}
        editorEnabled={entered}
        controller={controller}
        sessions={runtime.sessions}
        enabledSources={runtime.enabledSources}
        onBack={() => goBackFromFocusedRoute(navigation)}
        onOpenAccount={runtime.openAccount}
        onCheckAccount={runtime.checkAccount}
        onOpenMyTopics={(identityKey) => {
          const session = runtimeRef.current.sessions.yaohuo;
          if (!navigation.isFocused() || !session.currentUser || siteSessionIdentityKey(session) !== identityKey)
            return;
          const user = session.currentUser;
          discardYaohuoUserTopics(queryClient, runtimeRef.current.sessionEpochs, user.id);
          navigation.push('User', { user, initialTab: 'topics' });
        }}
        onOpenOriginal={(url) => {
          if (navigation.isFocused()) openHttpUrl(url, runtime.notify, WebBrowser.openBrowserAsync);
        }}
        onManageSources={() => openContentSourceSettings(navigation)}
      />
      {verification}
    </>
  );
}
