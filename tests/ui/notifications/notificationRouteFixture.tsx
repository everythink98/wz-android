import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { afterEach, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Text } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import type { ForumNotification } from '@/domain/notifications/models';
import type { Topic, UserReference } from '@/domain/forum/models';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { defaultNotificationState } from '@/platform/notifications/notificationStore';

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

jest.mock('react-native-render-html', () => {
  const ReactModule = require('react') as typeof React;
  const actual = jest.requireActual<typeof import('react-native-render-html')>('react-native-render-html/src');
  return {
    __esModule: true,
    ...actual,
    default: (props: React.ComponentProps<typeof actual.default>) => {
      if ('html' in props.source && props.source.html.includes('历史消息')) {
        mockHistoricalHtmlRender(props.source.html);
      }
      return ReactModule.createElement(actual.default, props);
    }
  };
});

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
  const { Text, View } = require('react-native') as typeof import('react-native');
  return {
    FlashList: ({
      data = [],
      ListEmptyComponent,
      ListFooterComponent,
      ListHeaderComponent,
      onEndReached,
      refreshControl,
      renderItem
    }: {
      data?: unknown[];
      ListEmptyComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
      onEndReached?: () => void;
      refreshControl?: React.ReactNode;
      renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
    }) => {
      ReactModule.useLayoutEffect(() => {
        mockNotificationListProbe.onCommit?.(data);
      });
      return ReactModule.createElement(
        View,
        null,
        ReactModule.createElement(Text, { testID: 'notification-list-end', onPress: onEndReached }, '列表末尾'),
        refreshControl,
        ReactModule.isValidElement<{ onRefresh?: () => void }>(refreshControl)
          ? ReactModule.createElement(
              Text,
              { testID: 'notification-list-refresh', onPress: refreshControl.props.onRefresh },
              '刷新'
            )
          : null,
        ListHeaderComponent,
        data.length === 0 ? ListEmptyComponent : null,
        ...data.map((item, index) => ReactModule.createElement(View, { key: index }, renderItem?.({ item, index }))),
        ListFooterComponent
      );
    }
  };
});

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined)
  }
}));

jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return {
    ...jest.requireActual<typeof import('lucide-react-native')>('lucide-react-native'),
    ChevronDown: Icon,
    ChevronRight: Icon,
    FileText: Icon,
    MessageSquare: Icon,
    SquarePen: Icon
  };
});

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 })
}));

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
  notifications: { source?: NotificationSource } | undefined;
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

export function linuxDoDetailTree(
  runtime: NotificationRouteRuntimeValue,
  item: ForumNotification,
  navigation: ReturnType<typeof createNavigationContainerRef<FocusTestStackParamList>>
) {
  return (
    <NotificationRouteRuntimeProvider value={runtime}>
      <NavigationContainer ref={navigation}>
        <FocusTestStack.Navigator initialRouteName="NotificationDetail">
          <FocusTestStack.Screen
            name="NotificationDetail"
            initialParams={{ notification: item, identityKey: 'linuxdo:7' }}
          >
            {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
          </FocusTestStack.Screen>
          <FocusTestStack.Screen name="Other">{() => <Text>其他页面</Text>}</FocusTestStack.Screen>
        </FocusTestStack.Navigator>
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>
  );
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

export function routeRuntime(gateway: NotificationRouteRuntimeValue['gateway']): NotificationRouteRuntimeValue {
  return {
    clearReadBlock: jest.fn(),
    sourceCleanupFailures: {},
    getReadBlock: jest.fn(() => undefined),
    reportReadError: jest.fn(),
    sessionEpochs: { nodeseek: 0, linuxdo: 0, yaohuo: 0, v2ex: 0 },
    openAccountSurface: jest.fn(async () => undefined),
    activeSources: ['nodeseek'],
    backgroundEnabled: false,
    backgroundError: '',
    composer: {
      ensureNodeImageApiKey: jest.fn(async () => 'node-image-key'),
      ensureWritableSession: jest.fn(async (source) => ({
        source,
        identityKey: `${source}:new-account`,
        sessionEpoch: 1
      })),
      getDiscourseEmojiUrls: jest.fn(async () => ({})),
      isWritableSessionTicketCurrent: jest.fn(() => true)
    },
    contentWidth: 360,
    enabledNotificationSources: notificationSources,
    gateway,
    identityKeys: { nodeseek: 'nodeseek:new-account' },
    identitySignature: 'nodeseek:new-account',
    notify: jest.fn(),
    onNavigationReady: jest.fn(),
    openSystemSettings: jest.fn(),
    permission: 'denied',
    ready: true,
    reconcileAccountStatus: jest.fn(async () => ({
      status: 'same' as const,
      session: createSiteSessionStates().nodeseek
    })),
    refreshSnapshots: jest.fn(),
    sessions: projectTestAccountSessions(createSiteSessionStates()),
    setCenterVisible: jest.fn(),
    requestPermission: jest.fn<NotificationRouteRuntimeValue['requestPermission']>(async () => ({
      status: 'completed',
      granted: false
    })),
    setGlobalEnabled: jest.fn<NotificationRouteRuntimeValue['setGlobalEnabled']>(async () => ({
      status: 'completed',
      granted: false
    })),
    setSourceEnabled: jest.fn(async () => undefined),
    state: defaultNotificationState(),
    unreadTotal: 0,
    initializationError: '',
    retryInitialization: jest.fn(async () => undefined)
  } as NotificationRouteRuntimeValue;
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
