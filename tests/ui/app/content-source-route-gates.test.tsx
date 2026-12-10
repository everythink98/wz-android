import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ComponentProps, ReactNode } from 'react';
import { CommonActions, StackActions } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RenderHTMLConfigProvider, TRenderEngineProvider } from 'react-native-render-html';
import type { Topic, UserReference } from '@/domain/forum/models';
import { compileForumContent } from '@/domain/forum/topicContentSplit';
import type { ForumNotification } from '@/domain/notifications/models';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { MoreRoute } from '@/features/more/MoreRoute';
import { MoreRouteRuntimeProvider, type MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { useTopicController } from '@/features/topic/useTopicController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import { useImagePreviewController } from '@/features/topic/media/useImagePreviewController';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { HTML_ALLOWED_INLINE_STYLES } from '@/ui/content/forumHtmlStyles';
import { createHtmlCustomElementModels } from '@/features/topic/rendering/htmlElementModels';
import { UserRoute } from '@/features/user/UserRoute';
import { UserRouteRuntimeProvider, type UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import { useUserController } from '@/features/user/useUserController';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { createTheme } from '@/ui/theme/tokens';
import { act, fireEvent, render, waitFor } from '../render';

const mockTopicScreen = jest.fn<(_props: unknown) => ReactNode>(() => null);
const mockOpenNetworkSettings = jest.fn();
const mockMoreNavigation = {
  replaceParams: jest.fn(),
  getParent: () => ({ navigate: mockOpenNetworkSettings }),
  isFocused: () => mockMoreFocused
};
let mockMoreRouteParams: { intent?: 'manage-content-sources' } | undefined;
let mockMoreFocused = true;
let mockMoreUtilities: {
  proxy: { open: () => void };
  settings: { changeVisible: (visible: boolean) => void; visible: boolean };
} | null = null;

jest.mock('@react-navigation/native', () => ({
  ...(jest.requireActual('@react-navigation/native') as Record<string, unknown>),
  useFocusEffect: (effect: () => void | (() => void)) => {
    const React = jest.requireActual<typeof import('react')>('react');
    React.useEffect(() => {
      if (!mockMoreFocused) return;
      return effect();
    }, [effect, mockMoreFocused]);
  },
  useIsFocused: () => mockMoreFocused,
  useNavigation: () => mockMoreNavigation,
  usePreventRemove: jest.fn(),
  useRoute: () => ({ params: mockMoreRouteParams }),
  useScrollToTop: jest.fn()
}));
jest.mock('@/features/topic/useTopicController', () => ({ useTopicController: jest.fn() }));
jest.mock('@/features/topic/useTopicSessionController', () => ({ useTopicSessionController: jest.fn() }));
jest.mock('@/features/topic/actions/useTopicActionsController', () => ({ useTopicActionsController: jest.fn() }));
jest.mock('@/features/topic/media/useImagePreviewController', () => ({ useImagePreviewController: jest.fn() }));
jest.mock('@/ui/media/ImagePreviewModal', () => ({ ImagePreviewModal: () => null }));
jest.mock('@shopify/flash-list', () => ({ useRecyclingState: (initialValue: unknown) => [initialValue, jest.fn()] }));
jest.mock('expo-video', () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({ pause: jest.fn(), play: jest.fn(), playing: false })
}));
jest.mock('@/features/topic/TopicScreen', () => ({ TopicScreen: (props: unknown) => mockTopicScreen(props) }));
jest.mock('@/features/user/UserScreen', () => ({ UserScreen: () => null }));
jest.mock('@/features/user/useUserController', () => ({ useUserController: jest.fn() }));
jest.mock('@/features/notifications/NotificationScreens', () => ({ NotificationsScreen: () => null }));
jest.mock('@/features/notifications/NotificationDetailScreen', () => ({ NotificationDetailScreen: () => null }));
jest.mock('@/features/notifications/NotificationSettingsScreen', () => ({ NotificationSettingsScreen: () => null }));
jest.mock('@/features/more/components/MoreAccountPanel', () => ({ MoreAccountPanel: () => null }));
jest.mock('@/features/more/components/MoreUpdatePanel', () => ({ MoreUpdatePanel: () => null }));
jest.mock('@/features/more/components/MoreUtilityPanels', () => ({
  MoreUtilityPanels: ({
    runtime,
    contentSourcesExpanded,
    onContentSourcesExpandedChange
  }: ComponentProps<typeof import('@/features/more/components/MoreUtilityPanels').MoreUtilityPanels>) => {
    mockMoreUtilities = runtime;
    const ReactModule = jest.requireActual<typeof import('react')>('react');
    const { ContentSourcesPanel } = jest.requireActual<typeof import('@/features/more/components/ContentSourcesPanel')>(
      '@/features/more/components/ContentSourcesPanel'
    );
    return ReactModule.createElement(ContentSourcesPanel, {
      expanded: contentSourcesExpanded,
      reorderable: runtime.backup.readerStatus === 'ready',
      preferences: runtime.settings.value.contentSources,
      onExpandedChange: onContentSourcesExpandedChange,
      onChange: runtime.settings.update
    });
  }
}));
jest.mock('react-native-gesture-handler', () => {
  return {
    usePanGesture: (config: Record<string, unknown>) => ({ config }),
    GestureDetector: ({ children }: { children: ReactNode }) => children
  };
});
jest.mock('react-native-webview', () => ({ WebView: () => null }));

const topic: Topic = {
  source: 'yaohuo',
  id: '42',
  title: '停用来源主题',
  author: 'alice',
  url: 'https://www.yaohuo.me/bbs-42.html',
  createdAt: '2026-01-01T00:00:00.000Z',
  replyCount: 0
};
const user: UserReference = {
  source: 'yaohuo',
  id: '7',
  username: 'alice',
  url: 'https://www.yaohuo.me/user-7.html'
};
const notification: ForumNotification = {
  source: 'yaohuo',
  id: '42',
  kind: 'reply',
  actor: { name: 'alice' },
  title: '停用来源消息',
  createdAt: null,
  unread: true,
  target: { type: 'information' }
};

const expectedManageContentSourcesAction = StackActions.popTo('MainTabs', {
  screen: 'more',
  params: { intent: 'manage-content-sources' }
});

beforeEach(() => {
  jest.clearAllMocks();
  mockTopicScreen.mockReset();
  mockTopicScreen.mockImplementation(() => null);
  mockMoreFocused = true;
  mockMoreRouteParams = undefined;
  mockMoreUtilities = null;
  mockMoreNavigation.replaceParams.mockClear();
});

function disabledReaderData() {
  const data = createEmptyReaderData();
  return {
    ...data,
    settings: {
      ...data.settings,
      contentSources: data.settings.contentSources.map((preference) =>
        preference.source === 'yaohuo' ? { ...preference, enabled: false } : preference
      )
    }
  };
}

describe('disabled content source route gates', () => {
  it('blocks a disabled Topic route before topic controllers mount', async () => {
    const dispatch = jest.fn();
    const data = disabledReaderData();
    const navigation = { dispatch, isFocused: () => true } as unknown as NativeStackScreenProps<
      RootStackParamList,
      'Topic'
    >['navigation'];
    const route = { key: 'topic', name: 'Topic', params: { topic } } as const;

    const view = await render(
      <TopicRouteRuntimeProvider value={{ enabledSources: [], reader: { data } } as unknown as TopicRouteRuntimeValue}>
        <TopicRoute navigation={navigation} route={route} />
      </TopicRouteRuntimeProvider>
    );

    expect(view.getByText('妖火已停用')).toBeTruthy();
    expect(view.getByText('该内容源已停用，启用后才能查看此内容。')).toBeTruthy();
    expect(useTopicSessionController).not.toHaveBeenCalled();
    expect(useTopicController).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('管理内容源'));
    expect(dispatch).toHaveBeenCalledWith(expectedManageContentSourcesAction);
    await fireEvent.press(view.getByLabelText('返回'));
    expect(dispatch).toHaveBeenLastCalledWith(CommonActions.goBack());
  });

  it('blocks a disabled User route before the user controller mounts', async () => {
    const dispatch = jest.fn();
    const data = disabledReaderData();
    const navigation = { dispatch, isFocused: () => true } as unknown as NativeStackScreenProps<
      RootStackParamList,
      'User'
    >['navigation'];
    const route = { key: 'user', name: 'User', params: { user } } as const;

    const view = await render(
      <UserRouteRuntimeProvider value={{ enabledSources: [], reader: { data } } as unknown as UserRouteRuntimeValue}>
        <UserRoute navigation={navigation} route={route} />
      </UserRouteRuntimeProvider>
    );

    expect(view.getByText('妖火已停用')).toBeTruthy();
    expect(view.getByText('该内容源已停用，启用后才能查看此内容。')).toBeTruthy();
    expect(useUserController).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('管理内容源'));
    expect(dispatch).toHaveBeenCalledWith(expectedManageContentSourcesAction);
    await fireEvent.press(view.getByLabelText('返回'));
    expect(dispatch).toHaveBeenLastCalledWith(CommonActions.goBack());
  });

  it('routes a disabled NotificationDetail through the same content-source management intent', async () => {
    const dispatch = jest.fn();
    const navigation = { dispatch, isFocused: () => true } as unknown as NativeStackScreenProps<
      RootStackParamList,
      'NotificationDetail'
    >['navigation'];
    const route = {
      key: 'notification',
      name: 'NotificationDetail',
      params: { identityKey: 'yaohuo:alice', notification }
    } as const;

    const view = await render(
      <NotificationRouteRuntimeProvider
        value={{ enabledNotificationSources: [] } as unknown as NotificationRouteRuntimeValue}
      >
        <NotificationDetailRoute navigation={navigation} route={route} />
      </NotificationRouteRuntimeProvider>
    );

    expect(view.getByText('妖火已停用')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('管理内容源'));
    expect(dispatch).toHaveBeenCalledWith(expectedManageContentSourcesAction);
    await fireEvent.press(view.getByLabelText('返回'));
    expect(dispatch).toHaveBeenLastCalledWith(CommonActions.goBack());
  });

  const moreCenter = {
    openCredits: jest.fn(),
    openLinuxDoCredit: jest.fn(),
    linuxDoCredit: {
      open: jest.fn(async () => undefined),
      connectSilently: jest.fn(async () => undefined),
      busy: false
    },
    linuxDoLevel: { refresh: jest.fn(), profile: null, error: '', busy: false },
    command: jest.fn<MoreRouteRuntimeValue['account']['center']['command']>(),
    nodeImageKey: {
      authorize: jest.fn(),
      clear: jest.fn(),
      save: jest.fn(async () => false),
      authorized: false,
      saved: false,
      busy: false
    },
    nodeSeek: { checkIn: jest.fn(), observeBoard: jest.fn(), state: { kind: 'idle' }, busy: false }
  } satisfies Pick<
    MoreRouteRuntimeValue['account']['center'],
    'openCredits' | 'openLinuxDoCredit' | 'linuxDoCredit' | 'linuxDoLevel' | 'command' | 'nodeImageKey' | 'nodeSeek'
  >;

  it('expands only for the management intent and then preserves local panel state', async () => {
    const data = createEmptyReaderData();
    const runtime = {
      account: { center: moreCenter, surfaces: { closeAll: jest.fn() } },
      diagnostics: { getCurrentScreen: () => 'more', metadata: {} },
      notify: jest.fn(),
      notifications: {},
      proxy: {},
      reader: {
        commit: jest.fn(),
        data,
        replace: jest.fn(async () => undefined),
        waitForSave: jest.fn(async () => undefined)
      },
      update: {}
    } as unknown as MoreRouteRuntimeValue;
    const tree = () => (
      <MoreRouteRuntimeProvider value={runtime}>
        <MoreRoute />
      </MoreRouteRuntimeProvider>
    );
    mockMoreNavigation.replaceParams.mockClear();
    mockMoreRouteParams = undefined;

    const view = await render(tree());

    expect(view.getByLabelText('展开内容源').props.accessibilityState.expanded).toBe(false);
    mockMoreRouteParams = { intent: 'manage-content-sources' };
    await view.rerender(tree());
    await waitFor(() => expect(view.getByLabelText('收起内容源').props.accessibilityState.expanded).toBe(true));
    expect(mockMoreNavigation.replaceParams).toHaveBeenCalledWith({});

    mockMoreRouteParams = undefined;
    await view.rerender(tree());
    expect(view.getByLabelText('收起内容源').props.accessibilityState.expanded).toBe(true);
    await fireEvent.press(view.getByLabelText('收起内容源'));
    await view.rerender(tree());
    expect(view.getByLabelText('展开内容源').props.accessibilityState.expanded).toBe(false);
  });

  it('closes global account surfaces on blur while preserving inline appearance', async () => {
    const data = createEmptyReaderData();
    const firstCloseAll = jest.fn();
    const secondCloseAll = jest.fn();
    const latestCloseAll = jest.fn();
    let runtime = {
      account: { center: moreCenter, surfaces: { closeAll: firstCloseAll } },
      diagnostics: { getCurrentScreen: () => 'more', metadata: {} },
      notify: jest.fn(),
      notifications: {},
      proxy: {},
      reader: {
        commit: jest.fn(),
        data,
        replace: jest.fn(async () => undefined),
        waitForSave: jest.fn(async () => undefined)
      },
      update: {}
    } as unknown as MoreRouteRuntimeValue;
    const tree = () => (
      <MoreRouteRuntimeProvider value={runtime}>
        <MoreRoute />
      </MoreRouteRuntimeProvider>
    );

    mockMoreFocused = false;
    const view = await render(tree());
    expect(firstCloseAll).not.toHaveBeenCalled();

    runtime = {
      ...runtime,
      account: { ...runtime.account, surfaces: { ...runtime.account.surfaces, closeAll: secondCloseAll } }
    };
    await view.rerender(tree());
    expect(firstCloseAll).not.toHaveBeenCalled();
    expect(secondCloseAll).not.toHaveBeenCalled();

    mockMoreFocused = true;
    await view.rerender(tree());
    expect(secondCloseAll).not.toHaveBeenCalled();

    runtime = {
      ...runtime,
      account: { ...runtime.account, surfaces: { ...runtime.account.surfaces, closeAll: latestCloseAll } }
    };
    await view.rerender(tree());
    expect(secondCloseAll).not.toHaveBeenCalled();
    expect(latestCloseAll).not.toHaveBeenCalled();

    await act(async () => {
      mockMoreUtilities?.proxy.open();
      mockMoreUtilities?.settings.changeVisible(true);
    });
    expect(mockOpenNetworkSettings).toHaveBeenCalledWith('NetworkSettings');
    expect(mockMoreUtilities?.settings.visible).toBe(true);

    mockMoreFocused = false;
    await view.rerender(tree());
    expect(latestCloseAll).toHaveBeenCalledTimes(1);
    const opens = mockOpenNetworkSettings.mock.calls.length;
    mockMoreUtilities?.proxy.open();
    expect(mockOpenNetworkSettings).toHaveBeenCalledTimes(opens);
    expect(mockMoreUtilities?.settings.visible).toBe(true);
  });

  it('remounts Topic media and sequences same-topic targets', async () => {
    const data = createEmptyReaderData();
    const enabledTopic: Topic = {
      ...topic,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-42-1'
    };
    const clearReplyFilters = jest.fn();
    jest.mocked(useTopicSessionController).mockReturnValue({
      state: { replyComposerIntent: { kind: 'closed' }, selectedTopic: enabledTopic },
      commands: {
        composer: { toggle: jest.fn() },
        view: { clearReplyFilters }
      }
    } as never);
    const locateReply = jest.fn();
    jest.mocked(useTopicController).mockImplementation(
      ({ location }) =>
        ({
          readingEntry: { location },
          loadedQuotedReplies: {},
          locateReply,
          openTopic: jest.fn(),
          refreshTopicReplies: jest.fn(),
          refreshWholeTopic: jest.fn(),
          topicBusy: false,
          topicDetail: null,
          topicError: null,
          topicFavorite: false,
          topicQueryKey: ['forum', 'nodeseek', 'topic'],
          topicReplies: []
        }) as never
    );
    jest.mocked(useTopicActionsController).mockReturnValue({} as never);
    jest.mocked(useImagePreviewController).mockReturnValue({
      closeImagePreview: jest.fn(),
      imagePreview: null,
      openImagePreview: jest.fn(),
      savePreviewImage: jest.fn(),
      selectPreviewImage: jest.fn()
    } as never);
    const navigation = {
      addListener: jest.fn(() => jest.fn()),
      dispatch: jest.fn(),
      goBack: jest.fn(),
      push: jest.fn(),
      isFocused: () => true,
      setParams: jest.fn()
    } as unknown as NativeStackScreenProps<RootStackParamList, 'Topic'>['navigation'];
    const route = {
      key: 'topic',
      name: 'Topic',
      params: { location: { kind: 'reply', target: { floor: 5 } }, locationRequestId: 7, topic: enabledTopic }
    } as const;
    const runtime = {
      account: {
        ensureNodeImageApiKey: jest.fn(),
        getLinuxDoUserAgent: jest.fn(() => ''),
        getNodeSeekUserAgent: jest.fn(() => ''),
        nodeSeekUserId: null,
        readGateway: { getEmojiUrls: jest.fn() },
        reconcileAccountStatus: jest.fn(),
        requestNodeSeekVerification: jest.fn(),
        sessionEpochs: initialForumSessionEpochs,
        sessionViewModels: { nodeseek: { currentUser: null } },
        showLinuxDoVerification: jest.fn(),
        showYaohuoLogin: jest.fn()
      },
      appActive: true,
      contentWidth: 360,
      ensureNetworkProxyReady: jest.fn(),
      fetcher: jest.fn(),
      networkProxyWebViewBlockMessage: '',
      nodeSeekMediaUserAgent: '',
      notify: jest.fn(),
      enabledSources: ['nodeseek'],
      reader: { commit: jest.fn(), data, dataRef: { current: data } },
      readerStyle: { settings: data.settings, theme: createTheme(data.settings) }
    } as unknown as TopicRouteRuntimeValue;
    const floorLinkRow = compileForumContent({
      html: '<a class="forum-floor-link" href="https://www.nodeseek.com/post-42-1#9">#9</a>',
      role: 'opening',
      source: 'nodeseek'
    }).rows[0];
    if (!floorLinkRow || floorLinkRow.type !== 'richText') throw new Error('Expected a floor-link rich-text row.');
    const tree = (transportIdentity: string) => (
      <ForumSessionEpochProvider sessionEpochs={initialForumSessionEpochs} transportIdentity={transportIdentity}>
        <TopicRouteRuntimeProvider value={runtime}>
          <TopicRoute navigation={navigation} route={route} />
        </TopicRouteRuntimeProvider>
      </ForumSessionEpochProvider>
    );

    mockTopicScreen.mockClear();
    const view = await render(tree('loading'));
    const loadingIdentity = (mockTopicScreen.mock.calls.at(-1)?.[0] as { html: { mediaSessionIdentity: string } }).html
      .mediaSessionIdentity;
    await view.rerender(tree('applied'));
    const appliedIdentity = (mockTopicScreen.mock.calls.at(-1)?.[0] as { html: { mediaSessionIdentity: string } }).html
      .mediaSessionIdentity;

    expect(loadingIdentity).toMatch(/:loading$/);
    expect(appliedIdentity).toMatch(/:applied$/);
    expect(appliedIdentity).not.toBe(loadingIdentity);

    mockTopicScreen.mockImplementation((rawProps) => {
      const screen = rawProps as {
        html: ReturnType<typeof useHtmlRenderingController> & { contentWidth: number };
      };
      return (
        <TRenderEngineProvider
          allowedStyles={HTML_ALLOWED_INLINE_STYLES}
          baseStyle={screen.html.htmlBaseStyle}
          classesStyles={screen.html.htmlClassesStyles}
          customHTMLElementModels={createHtmlCustomElementModels('standard')}
          ignoredDomTags={['script', 'style', 'noscript']}
          ignoredStyles={screen.html.htmlIgnoredStyles}
          tagsStyles={screen.html.htmlTagsStyles}
        >
          <RenderHTMLConfigProvider
            renderers={screen.html.htmlRenderers}
            renderersProps={screen.html.htmlRenderersProps}
          >
            <TopicContentBlock contentWidth={360} row={floorLinkRow} />
          </RenderHTMLConfigProvider>
        </TRenderEngineProvider>
      );
    });
    await view.rerender(tree('applied'));
    const floorLink = view.getByText('#9');
    await fireEvent.press(floorLink);
    await fireEvent.press(floorLink);
    expect(navigation.setParams).toHaveBeenNthCalledWith(1, {
      location: { kind: 'reply', target: { floor: 9, pageHint: 1 } },
      locationRequestId: 8
    });
    expect(navigation.setParams).toHaveBeenNthCalledWith(2, {
      location: { kind: 'reply', target: { floor: 9, pageHint: 1 } },
      locationRequestId: 9
    });
    const resolveCreatedReply = jest.mocked(useTopicController).mock.calls.at(-1)?.[0].onReplyLocationResolved;
    await act(async () =>
      resolveCreatedReply?.({ kind: 'reply', target: { commentId: 12187538, floor: 16, pageHint: 2 } })
    );
    expect(navigation.setParams).toHaveBeenNthCalledWith(3, {
      location: { kind: 'reply', target: { commentId: 12187538, floor: 16, pageHint: 2 } },
      locationRequestId: 10
    });
    expect(clearReplyFilters).toHaveBeenCalledTimes(3);
    expect(locateReply).not.toHaveBeenCalled();
  });
});
