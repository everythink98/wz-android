import { type NotificationAdapter } from '@/sources/notificationAdapter';
import { projectTestAccountSessions, createSiteSessionStates } from '../../helpers/accountSessions';
import { afterEach, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Text } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import type { ForumNotification } from '@/domain/notifications/models';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { Topic, UserReference } from '@/domain/forum/models';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { defaultNotificationState } from '@/platform/notifications/notificationStore';
import { forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadRecovery } from '../../../src/forum/readRecovery';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { render } from '../render';

afterEach(() => {
  setDiagnosticWriter(null);
  jest.useRealTimers();
});

export let mockListNavigationProps: React.ComponentProps<
  typeof import('@/features/notifications/NotificationScreens').NotificationsScreen
>;

export let mockDetailNavigationProps: React.ComponentProps<
  typeof import('@/features/notifications/NotificationDetailScreen').NotificationDetailScreen
>;

jest.mock('@/features/notifications/NotificationScreens', () => {
  const actual = jest.requireActual<typeof import('@/features/notifications/NotificationScreens')>(
    '@/features/notifications/NotificationScreens'
  );
  return {
    ...actual,
    NotificationsScreen: (props: typeof mockListNavigationProps) => {
      mockListNavigationProps = props;
      return <actual.NotificationsScreen {...props} />;
    }
  };
});

jest.mock('@/features/notifications/NotificationDetailScreen', () => {
  const actual = jest.requireActual<typeof import('@/features/notifications/NotificationDetailScreen')>(
    '@/features/notifications/NotificationDetailScreen'
  );
  return {
    ...actual,
    NotificationDetailScreen: (props: typeof mockDetailNavigationProps) => {
      mockDetailNavigationProps = props;
      return <actual.NotificationDetailScreen {...props} />;
    }
  };
});

export const mockHistoricalHtmlRender = jest.fn<(html: string) => void>();

jest.mock('react-native-render-html', () =>
  require('../renderHtmlMock').createRenderHtmlMock({
    wrapActualDefault: (props: { source: { html?: string } }) => {
      if ('html' in props.source && props.source.html?.includes('历史消息')) {
        mockHistoricalHtmlRender(props.source.html);
      }
    }
  })
);

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn()
}));

jest.mock('@/platform/notifications/notificationSystem', () =>
  jest.requireActual<typeof import('../notificationSystemMock')>('../notificationSystemMock').mockNotificationSystem()
);

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  clearLastNotificationResponse: jest.fn(),
  getLastNotificationResponse: jest.fn(() => null)
}));

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual<typeof import('react-native-gesture-handler')>('react-native-gesture-handler'),
  ScrollView: require('react-native').ScrollView
}));

export const mockGetDocumentAsync = jest.mocked(DocumentPicker.getDocumentAsync);

export const mockNotificationListProbe: { onCommit?: (data: unknown[]) => void } = {};

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { Text } = require('react-native') as typeof import('react-native');
  return require('../flashListMock').createFlashListMock({
    beforeHeader: (props: { onEndReached?: () => void; refreshControl?: React.ReactNode }) =>
      ReactModule.createElement(
        ReactModule.Fragment,
        null,
        ReactModule.createElement(Text, { testID: 'notification-list-end', onPress: props.onEndReached }, '列表末尾'),
        props.refreshControl,
        ReactModule.isValidElement<{ onRefresh?: () => void }>(props.refreshControl)
          ? ReactModule.createElement(
              Text,
              { testID: 'notification-list-refresh', onPress: props.refreshControl.props.onRefresh },
              '刷新'
            )
          : null
      ),
    containerProps: () => ({}),
    getItemKey: (_item: unknown, index: number) => index,
    onRender: (props: { data?: unknown[] }) => {
      const data = props.data ?? [];
      ReactModule.useLayoutEffect(() => {
        mockNotificationListProbe.onCommit?.(data);
      });
    }
  });
});

jest.mock('@react-native-async-storage/async-storage', () => require('../storageMock').createEmptyAsyncStorageMock());

export function newAccountListKey(source: 'all' | 'nodeseek') {
  return forumQueryKeys.notificationList({
    source,
    categoryId: source === 'all' ? null : 'replies',
    identityKey: 'nodeseek:new-account',
    unreadOnly: false
  });
}

export const notification: ForumNotification = {
  source: 'nodeseek',
  id: 'reply:old-account',
  kind: 'reply',
  actor: { name: '张三' },
  title: '旧账号消息',
  createdAt: null,
  unread: true,
  target: { type: 'information' }
};

export type FocusTestStackParamList = {
  NotificationDetail: { notification: ForumNotification; identityKey: string };
  NotificationSettings: undefined;
  notifications: MainTabParamList['notifications'];
  MainTabs: RootStackParamList['MainTabs'];
  Other: undefined;
  User: { user: UserReference };
  Topic: { topic: Topic };
};

export const FocusTestStack = createNativeStackNavigator<FocusTestStackParamList>();

export function detailNavigation(isFocused = () => true) {
  return { navigate: jest.fn(), setParams: jest.fn(), isFocused };
}

export function notificationDetailTree(
  runtime: NotificationRouteRuntimeValue,
  {
    notification,
    identityKey,
    key = 'notification-detail',
    navigation = { navigate: jest.fn(), setParams: jest.fn() }
  }: FocusTestStackParamList['NotificationDetail'] & {
    key?: string;
    navigation?: { navigate: jest.Mock; setParams?: jest.Mock; setOptions?: jest.Mock; isFocused?: () => boolean };
  }
) {
  return (
    <NotificationRouteRuntimeProvider value={runtime}>
      <NavigationContainer>
        <NotificationDetailRoute
          navigation={navigation as never}
          route={{ key, name: 'NotificationDetail', params: { notification, identityKey } }}
        />
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>
  );
}

export function renderWithQuery(element: React.ReactElement) {
  return render(element, { wrapper: QueryTestWrapper });
}

export function renderNotificationDetail(...args: Parameters<typeof notificationDetailTree>) {
  return renderWithQuery(notificationDetailTree(...args));
}

export function authorizedNotificationGateway(
  options: Pick<Parameters<typeof createNotificationGateway>[0], 'readAccess'> &
    Partial<Parameters<typeof createNotificationGateway>[0]>
) {
  return createNotificationGateway({
    sourceAllowed: () => true,
    privateAccessAllowed: () => true,
    privateWriteAllowed: () => true,
    requestSessionEpoch: () => 0,
    onSessionExpired: jest.fn(),
    requestAccountRecheck: () => undefined,
    ...options
  });
}

export function runtimeNotificationGateway(
  site: NotificationSource,
  getRuntime: () => NotificationRouteRuntimeValue,
  options: Pick<Parameters<typeof createNotificationGateway>[0], 'adapters' | 'readAccess'>
) {
  function allowed(source: NotificationSource, identityKey: string) {
    const runtime = getRuntime();
    return source === site && runtime.identityKeys[site] === identityKey && runtime.activeSources.includes(site);
  }
  return authorizedNotificationGateway({
    ...options,
    privateAccessAllowed: allowed,
    privateWriteAllowed: allowed,
    requestSessionEpoch: (source) => getRuntime().sessionEpochs[source],
    sourceAllowed: (source) => source === site
  });
}

export function captureVerification(runtime: NotificationRouteRuntimeValue) {
  const request: { recovery?: ReadRecovery } = {};
  runtime.openAccountSurface = jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
    async (_source, _message, action) => {
      request.recovery = action && 'queryKey' in action ? action : undefined;
    }
  );
  return request;
}

export function focusedDetailTree(
  runtime: NotificationRouteRuntimeValue,
  item: ForumNotification,
  navigation: ReturnType<typeof createNavigationContainerRef<FocusTestStackParamList>>,
  identityKey: string,
  other: React.ReactElement | null = null
) {
  return (
    <NotificationRouteRuntimeProvider value={runtime}>
      <NavigationContainer ref={navigation}>
        <FocusTestStack.Navigator initialRouteName="NotificationDetail">
          <FocusTestStack.Screen name="NotificationDetail" initialParams={{ notification: item, identityKey }}>
            {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
          </FocusTestStack.Screen>
          <FocusTestStack.Screen name="Other">{() => other}</FocusTestStack.Screen>
          <FocusTestStack.Screen name="MainTabs">{() => null}</FocusTestStack.Screen>
        </FocusTestStack.Navigator>
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>
  );
}

export function linuxDoDetailTree(
  runtime: NotificationRouteRuntimeValue,
  item: ForumNotification,
  navigation: ReturnType<typeof createNavigationContainerRef<FocusTestStackParamList>>
) {
  return focusedDetailTree(runtime, item, navigation, 'linuxdo:7', <Text>其他页面</Text>);
}

export function MutableNotificationRuntime({
  initial,
  publish,
  tree
}: {
  initial: NotificationRouteRuntimeValue;
  publish: React.RefObject<((runtime: NotificationRouteRuntimeValue) => void) | null>;
  tree: (runtime: NotificationRouteRuntimeValue) => React.ReactElement;
}) {
  const [runtime, setRuntime] = React.useState(initial);
  React.useImperativeHandle(publish, () => setRuntime, []);
  return tree(runtime);
}

type Gateway = NotificationRouteRuntimeValue['gateway'];

function unexpectedRequest(): never {
  throw new Error('Unexpected notification request');
}

export function listAdapter(
  overrides: Pick<NotificationAdapter, 'listPage'> & Partial<Pick<NotificationAdapter, 'getCategories'>>
): NotificationAdapter {
  return {
    getCategories: unexpectedRequest,
    loadDetail: unexpectedRequest,
    markRead: unexpectedRequest,
    readUnreadSnapshot: unexpectedRequest,
    replyToConversation: unexpectedRequest,
    ...overrides
  };
}

export function notificationGateway(overrides: Partial<Gateway> = {}): Gateway {
  return {
    getCategories: jest.fn<Gateway['getCategories']>(unexpectedRequest),
    listPage: jest.fn<Gateway['listPage']>(unexpectedRequest),
    listAllPage: jest.fn<Gateway['listAllPage']>(unexpectedRequest),
    loadDetail: jest.fn<Gateway['loadDetail']>(unexpectedRequest),
    loadEarlierMessages: jest.fn<Gateway['loadEarlierMessages']>(unexpectedRequest),
    loadLaterMessages: jest.fn<Gateway['loadLaterMessages']>(unexpectedRequest),
    readUnreadSnapshot: jest.fn<Gateway['readUnreadSnapshot']>(unexpectedRequest),
    markRead: jest.fn<Gateway['markRead']>(unexpectedRequest),
    markAllRead: jest.fn<Gateway['markAllRead']>(unexpectedRequest),
    replyToConversation: jest.fn<Gateway['replyToConversation']>(unexpectedRequest),
    setPolicyAcceptance: jest.fn<Gateway['setPolicyAcceptance']>(unexpectedRequest),
    uploadReplyImage: jest.fn<Gateway['uploadReplyImage']>(unexpectedRequest),
    resolveLinuxDoUpload: jest.fn<Gateway['resolveLinuxDoUpload']>(unexpectedRequest),
    loadLinuxDoPollCapabilities: jest.fn<Gateway['loadLinuxDoPollCapabilities']>(unexpectedRequest),
    loadLinuxDoTemplates: jest.fn<Gateway['loadLinuxDoTemplates']>(unexpectedRequest),
    recordLinuxDoTemplateUse: jest.fn<Gateway['recordLinuxDoTemplateUse']>(unexpectedRequest),
    ...overrides
  };
}

export function routeRuntime(gateway: Gateway = notificationGateway()): NotificationRouteRuntimeValue {
  return {
    clearReadBlock: jest.fn(),
    sourceCleanupFailures: {},
    getReadBlock: jest.fn(() => undefined),
    readBlocks: {},
    reportReadError: jest.fn(),
    sessionEpochs: { ...initialForumSessionEpochs },
    openAccountSurface: jest.fn(async () => undefined),
    activeSources: ['nodeseek'],
    backgroundEnabled: false,
    backgroundError: '',
    composer: {
      ensureNodeImageApiKey: jest.fn(async () => 'node-image-key'),
      ensureWritableSession: jest.fn(async (source: NotificationSource) => ({
        source,
        identityKey: `${source}:new-account`,
        sessionEpoch: 0
      })),
      getDiscourseEmojiUrls: jest.fn(async () => ({})),
      isWritableSessionTicketCurrent: jest.fn(() => true)
    },
    contentWidth: 360,
    visibleNotificationSources: notificationSources,
    gateway,
    identityKeys: { nodeseek: 'nodeseek:new-account' },
    identitySignature: 'nodeseek:new-account',
    notify: jest.fn(),
    notificationOpen: { isCurrent: jest.fn(() => false), blocked: jest.fn(), arrived: jest.fn() },
    openSystemSettings: jest.fn(async () => undefined),
    permission: 'denied',
    ready: true,
    reconcileAccountStatus: jest.fn(async () => ({
      status: 'same' as const,
      session: createSiteSessionStates().nodeseek
    })),
    refreshSnapshots: jest.fn(async () => []),
    sessions: projectTestAccountSessions(createSiteSessionStates()),
    setCenterVisible: jest.fn(),
    requestPermission: jest.fn<NotificationRouteRuntimeValue['requestPermission']>().mockResolvedValue('denied'),
    setGlobalEnabled: jest.fn<NotificationRouteRuntimeValue['setGlobalEnabled']>().mockResolvedValue('denied'),
    setSourceEnabled: jest.fn(async () => undefined),
    state: defaultNotificationState(),
    initializationError: '',
    retryInitialization: jest.fn(async () => undefined)
  };
}

export function privateMessageRow(id: number, viewed = false) {
  return {
    id,
    sender_id: 9,
    receiver_id: 7,
    content: `私信 ${id}`,
    created_at: `2026-10-02T00:00:${String(id).padStart(2, '0')}Z`,
    is_markdown: false,
    viewed
  };
}
