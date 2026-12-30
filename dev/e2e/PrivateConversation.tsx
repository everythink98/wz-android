import { useMemo, useState } from 'react';
import { Button, Text, View } from 'react-native';
import { PortalHost } from '@gorhom/portal';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { QueryClientProvider } from '@tanstack/react-query';
import { AppFrame } from '@/app/AppComposition';
import { useAppRuntime } from '@/app/useAppRuntime';
import type { ForumNotification } from '@/domain/notifications/models';
import { forumReadPlans } from '@/domain/forum/readPlan';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import { NotificationRouteRuntimeProvider } from '@/features/notifications/NotificationRouteRuntime';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider } from '@/features/topic/TopicRouteRuntime';
import { appQueryClient } from '@/platform/query/serverState';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import {
  authenticatedReadPlan,
  createLoggedInSession,
  createSiteSessionStates,
  projectTestAccountSessions
} from '../../tests/helpers/accountSessions';
import { createTestTopic } from '../../tests/helpers/topicFixtures';
import { NotificationArrival } from './NotificationArrival';

const Stack = createNativeStackNavigator<RootStackParamList>();
const source = 'linuxdo';
const sessions = projectTestAccountSessions(createSiteSessionStates({ linuxdo: createLoggedInSession(source) }));
const identityKey = accountSessionIdentityKey(sessions.linuxdo);
const scope = { identityKey, sessionEpoch: 0 };
const notification: ForumNotification = {
  source,
  id: 'private-topic:42',
  kind: 'private-message',
  title: '离线私信',
  actor: { name: 'alice' },
  createdAt: null,
  unread: false,
  target: { type: 'private-conversation', conversationId: '42' }
};
const topic = prepareTopicContent({
  ...createTestTopic(source, '42', { title: notification.title, isPrivateMessage: true, privateMessageScope: scope }),
  canCreatePost: true,
  commentId: 420,
  replyCount: 0,
  contentHtml: '<p>本机已有会话</p>',
  replies: []
});
const getReadPlan = authenticatedReadPlan();
const composer = {
  ensureWritableSession: async () => ({ source, ...scope }) as const,
  isWritableSessionTicketCurrent: (ticket: typeof scope & { source: string }) =>
    ticket.source === source && ticket.identityKey === identityKey && ticket.sessionEpoch === 0,
  getDiscourseEmojiUrls: async () => ({})
};

type Routes = NonNullable<ReturnType<typeof useAppRuntime>['routes']>;
// Share the real write session between the two routes. Count dispatches outside of either editor.
function ConversationRoutes({
  routes,
  forumCatalog
}: {
  routes: Routes;
  forumCatalog: ReturnType<typeof useAppRuntime>['forumCatalog'];
}) {
  const [replies, setReplies] = useState(0);
  const [uploads, setUploads] = useState(0);
  const [screen, setScreen] = useState<'NotificationDetail' | 'Topic' | 'arrival'>('NotificationDetail');
  const values = useMemo(() => {
    const { notificationRouteRuntime: messages, topicRouteRuntime: topics } = routes;
    const sessionEpochs = { ...messages.sessionEpochs, linuxdo: 0 };
    const notifications: typeof messages = {
      ...messages,
      sessions,
      sessionEpochs,
      activeSources: [source],
      visibleNotificationSources: [source],
      identityKeys: { linuxdo: identityKey },
      identitySignature: identityKey,
      composer: { ...messages.composer, ...composer },
      gateway: {
        ...messages.gateway,
        loadDetail: async () => ({
          notification,
          title: notification.title,
          messages: [],
          reply: { format: 'markdown' }
        }),
        async replyToConversation(
          item,
          body,
          { expectedIdentityKey: owner, signal, dispatchState: dispatch, expectedSessionEpoch: epoch }
        ) {
          if (
            item.id !== notification.id ||
            owner !== identityKey ||
            epoch !== 0 ||
            signal?.aborted ||
            !body.trim() ||
            !dispatch
          )
            throw new Error('未登记的私信请求');
          dispatch.mayHaveSent = true;
          setReplies((n) => n + 1);
          return { kind: 'unconfirmed', message: '原站未确认发送成功，请刷新会话后确认。' };
        },
        async uploadReplyImage(site, request) {
          if (
            site !== source ||
            request.privateConversationId !== '42' ||
            request.expectedIdentityKey !== identityKey ||
            request.expectedSessionEpoch !== scope.sessionEpoch ||
            request.signal?.aborted ||
            !request.dispatchState
          )
            throw new Error('未登记的上传请求');
          request.beforeSend?.();
          request.dispatchState.mayHaveSent = true;
          setUploads((n) => n + 1);
          throw new Error('上传回执丢失');
        }
      }
    };
    const detail: typeof topics = {
      ...topics,
      enabledSources: [source],
      fetcher: async (_, init) => {
        if (init?.method === 'POST') setReplies((n) => n + 1);
        throw new Error('离线主题不允许额外请求');
      },
      account: {
        ...topics.account,
        ...composer,
        sessionViewModels: sessions,
        sessionEpochs,
        readGateway: {
          ...topics.account.readGateway,
          getReadPlan,
          getReadPlans: (site, ...operations) => forumReadPlans(operations, (op) => getReadPlan(site, op)),
          getEmojiUrls: composer.getDiscourseEmojiUrls,
          getTopic: async ({ source: site, id }) => {
            if (site !== source || id !== topic.id) throw new Error('未登记的主题');
            return topic;
          },
          getReplies: async () => ({
            items: [],
            currentPage: 1,
            hasMore: false,
            nextPage: null,
            isPrivateMessage: true
          })
        }
      }
    };
    return { notifications, detail };
  }, [routes]);
  if (screen === 'arrival')
    return (
      <NotificationArrival
        routes={{ ...routes, topicRouteRuntime: values.detail, notificationRouteRuntime: values.notifications }}
        forumCatalog={forumCatalog}
        topic={topic}
        notification={notification}
      />
    );
  return (
    <NotificationRouteRuntimeProvider value={values.notifications}>
      <TopicRouteRuntimeProvider value={values.detail}>
        <View style={{ marginTop: 36, backgroundColor: 'white', alignItems: 'center' }}>
          <Text style={{ color: 'black' }}>
            本机接收回复 {replies} 次，上传 {uploads} 次
          </Text>
          <Button
            title={screen === 'Topic' ? '返回私信' : '清除测试读取缓存并打开主题'}
            onPress={() => {
              appQueryClient.clear();
              setScreen(screen === 'Topic' ? 'NotificationDetail' : 'Topic');
            }}
          />
          {screen === 'NotificationDetail' && <Button title="通知抵达" onPress={() => setScreen('arrival')} />}
        </View>
        <NavigationContainer key={screen}>
          <Stack.Navigator initialRouteName={screen}>
            <Stack.Screen
              name="NotificationDetail"
              component={NotificationDetailRoute}
              initialParams={{ notification, identityKey }}
            />
            <Stack.Screen name="Topic" component={TopicRoute} initialParams={{ topic }} />
          </Stack.Navigator>
        </NavigationContainer>
      </TopicRouteRuntimeProvider>
    </NotificationRouteRuntimeProvider>
  );
}

function Frame() {
  const { routes, readerStyleContext, appStyles, theme, forumCatalog } = useAppRuntime();
  return (
    <ReaderStyleProvider value={readerStyleContext}>
      <AppFrame styles={appStyles} dark={theme.dark} accountHost={<PortalHost name="notification-tap" />}>
        {routes && <ConversationRoutes routes={routes} forumCatalog={forumCatalog} />}
      </AppFrame>
    </ReaderStyleProvider>
  );
}

export function PrivateConversation() {
  return (
    <QueryClientProvider client={appQueryClient}>
      <Frame />
    </QueryClientProvider>
  );
}
