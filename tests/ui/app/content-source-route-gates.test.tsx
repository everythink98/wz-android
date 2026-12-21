import { authenticatedMediaLanes } from '../../helpers/media';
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
import { QueryTestWrapper } from '../QueryTestWrapper';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { useTopicController } from '@/features/topic/useTopicController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import type { TopicScreen } from '@/features/topic/TopicScreen';
import { useImagePreviewController } from '@/features/topic/media/useImagePreviewController';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { HTML_ALLOWED_INLINE_STYLES } from '@/ui/content/forumHtmlStyles';
import { createHtmlCustomElementModels } from '@/features/topic/rendering/htmlElementModels';
import { UserRoute } from '@/features/user/UserRoute';
import { UserRouteRuntimeProvider, type UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import { useUserController } from '@/features/user/useUserController';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { createSiteSessionStates, projectTestAccountSessions } from '../../helpers/accountSessions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { createTheme } from '@/ui/theme/tokens';
import { act, fireEvent, render, waitFor } from '../render';
import { expectNoCalls, expectTexts } from '../checks';
import {
  disableYaohuo,
  disabledTopic as topic,
  moreAccountServices,
  moreUtilityServices
} from './sourceNavigationFixture';
import { informationNotification } from '../../helpers/notificationFixtures';

type TopicProps = ComponentProps<typeof TopicScreen>;
const mockTopicScreen = jest.fn<(_props: TopicProps) => ReactNode>(() => null);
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
jest.mock('@/features/topic/TopicScreen', () => ({ TopicScreen: (props: TopicProps) => mockTopicScreen(props) }));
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

const user: UserReference = {
  source: 'yaohuo',
  id: '7',
  username: 'alice',
  url: 'https://www.yaohuo.me/user-7.html'
};
const notification: ForumNotification = informationNotification({
  source: 'yaohuo',
  id: '42',
  actor: { name: 'alice' },
  title: '停用来源消息',
  unread: true
});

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

function disabledNavigation<T extends 'Topic' | 'User' | 'NotificationDetail'>() {
  const dispatch = jest.fn();
  const navigation = { dispatch, isFocused: () => true } as unknown as NativeStackScreenProps<
    RootStackParamList,
    T
  >['navigation'];
  return { dispatch, navigation };
}

async function expectManageAndBack(view: Awaited<ReturnType<typeof render>>, dispatch: jest.Mock) {
  await fireEvent.press(view.getByLabelText('管理内容源'));
  expect(dispatch).toHaveBeenCalledWith(expectedManageContentSourcesAction);
  await fireEvent.press(view.getByLabelText('返回'));
  expect(dispatch).toHaveBeenLastCalledWith(CommonActions.goBack());
}

describe('disabled content source route gates', () => {
  it('blocks a disabled Topic route before topic controllers mount', async () => {
    const { dispatch, navigation } = disabledNavigation<'Topic'>();
    const data = disableYaohuo();
    const route = { key: 'topic', name: 'Topic', params: { topic } } as const;

    const view = await render(
      <TopicRouteRuntimeProvider value={{ enabledSources: [], reader: { data } } as unknown as TopicRouteRuntimeValue}>
        <TopicRoute navigation={navigation} route={route} />
      </TopicRouteRuntimeProvider>
    );

    expectTexts(view, '妖火已停用', '该内容源已停用，启用后才能查看此内容。');
    expectNoCalls({ useTopicSessionController, useTopicController });

    await expectManageAndBack(view, dispatch);
  });

  it('blocks a disabled User route before the user controller mounts', async () => {
    const { dispatch, navigation } = disabledNavigation<'User'>();
    const data = disableYaohuo();
    const route = { key: 'user', name: 'User', params: { user } } as const;

    const view = await render(
      <UserRouteRuntimeProvider value={{ enabledSources: [], reader: { data } } as unknown as UserRouteRuntimeValue}>
        <UserRoute navigation={navigation} route={route} />
      </UserRouteRuntimeProvider>
    );

    expectTexts(view, '妖火已停用', '该内容源已停用，启用后才能查看此内容。');
    expect(useUserController).not.toHaveBeenCalled();

    await expectManageAndBack(view, dispatch);
  });

  it('routes a disabled NotificationDetail through the same content-source management intent', async () => {
    const { dispatch, navigation } = disabledNavigation<'NotificationDetail'>();
    const route = {
      key: 'notification',
      name: 'NotificationDetail',
      params: { identityKey: 'yaohuo:alice', notification }
    } as const;

    const view = await render(
      <NotificationRouteRuntimeProvider
        value={{ visibleNotificationSources: [] } as unknown as NotificationRouteRuntimeValue}
      >
        <NotificationDetailRoute navigation={navigation} route={route} />
      </NotificationRouteRuntimeProvider>
    );

    expect(view.getByText('妖火已停用')).toBeTruthy();
    await expectManageAndBack(view, dispatch);
  });

  const moreCenter = {
    openCredits: jest.fn(),
    openLinuxDoCredit: jest.fn(),
    ...moreAccountServices(),
    command: jest.fn<MoreRouteRuntimeValue['account']['center']['command']>()
  } satisfies Pick<
    MoreRouteRuntimeValue['account']['center'],
    'openCredits' | 'openLinuxDoCredit' | 'linuxDoCredit' | 'linuxDoLevel' | 'command' | 'nodeImageKey' | 'nodeSeek'
  >;

  function moreRuntime(closeAll = jest.fn()) {
    return {
      account: { center: moreCenter, surfaces: { closeAll } },
      ...moreUtilityServices(createEmptyReaderData().settings, 'ready')
    } as unknown as MoreRouteRuntimeValue;
  }

  function moreTree(runtime: MoreRouteRuntimeValue) {
    return (
      <MoreRouteRuntimeProvider value={runtime}>
        <MoreRoute />
      </MoreRouteRuntimeProvider>
    );
  }

  it('expands only for the management intent and then preserves local panel state', async () => {
    const runtime = moreRuntime();
    mockMoreNavigation.replaceParams.mockClear();
    mockMoreRouteParams = undefined;

    const view = await render(moreTree(runtime));

    expect(view.getByLabelText('展开内容源').props.accessibilityState.expanded).toBe(false);
    mockMoreRouteParams = { intent: 'manage-content-sources' };
    await view.rerender(moreTree(runtime));
    await waitFor(() => expect(view.getByLabelText('收起内容源').props.accessibilityState.expanded).toBe(true));
    expect(mockMoreNavigation.replaceParams).toHaveBeenCalledWith({});

    mockMoreRouteParams = undefined;
    await view.rerender(moreTree(runtime));
    expect(view.getByLabelText('收起内容源').props.accessibilityState.expanded).toBe(true);
    await fireEvent.press(view.getByLabelText('收起内容源'));
    await view.rerender(moreTree(runtime));
    expect(view.getByLabelText('展开内容源').props.accessibilityState.expanded).toBe(false);
  });

  it('closes global account surfaces on blur while preserving inline appearance', async () => {
    const firstCloseAll = jest.fn();
    const secondCloseAll = jest.fn();
    const latestCloseAll = jest.fn();
    let runtime = moreRuntime(firstCloseAll);
    mockMoreFocused = false;
    const view = await render(moreTree(runtime));
    expect(firstCloseAll).not.toHaveBeenCalled();

    runtime = {
      ...runtime,
      account: { ...runtime.account, surfaces: { ...runtime.account.surfaces, closeAll: secondCloseAll } }
    };
    await view.rerender(moreTree(runtime));
    expectNoCalls({ firstCloseAll, secondCloseAll });

    mockMoreFocused = true;
    await view.rerender(moreTree(runtime));
    expect(secondCloseAll).not.toHaveBeenCalled();

    runtime = {
      ...runtime,
      account: { ...runtime.account, surfaces: { ...runtime.account.surfaces, closeAll: latestCloseAll } }
    };
    await view.rerender(moreTree(runtime));
    expectNoCalls({ secondCloseAll, latestCloseAll });

    await act(async () => {
      mockMoreUtilities?.proxy.open();
      mockMoreUtilities?.settings.changeVisible(true);
    });
    expect(mockOpenNetworkSettings).toHaveBeenCalledWith('NetworkSettings');
    expect(mockMoreUtilities?.settings.visible).toBe(true);

    mockMoreFocused = false;
    await view.rerender(moreTree(runtime));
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
    const requestReplyLocation = jest.fn();
    jest.mocked(useTopicController).mockImplementation(
      ({ location }) =>
        ({
          readingEntry: { location },
          loadedQuotedReplies: {},
          requestReplyLocation,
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
        sessionViewModels: projectTestAccountSessions(createSiteSessionStates()),
        showLinuxDoVerification: jest.fn(),
        requestYaohuoVerification: jest.fn(() => true),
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
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={initialForumSessionEpochs}
        transportIdentity={transportIdentity}
      >
        <TopicRouteRuntimeProvider value={runtime}>
          <TopicRoute navigation={navigation} route={route} />
        </TopicRouteRuntimeProvider>
      </ForumSessionEpochProvider>
    );

    mockTopicScreen.mockClear();
    const view = await render(tree('loading'), { wrapper: QueryTestWrapper });
    const loadingIdentity = mockTopicScreen.mock.calls.at(-1)![0].html.mediaSessionIdentity;
    await view.rerender(tree('applied'));
    const appliedIdentity = mockTopicScreen.mock.calls.at(-1)![0].html.mediaSessionIdentity;

    expect(loadingIdentity).toMatch(/:loading:authenticated$/);
    expect(appliedIdentity).toMatch(/:applied:authenticated$/);
    expect(appliedIdentity).not.toBe(loadingIdentity);

    mockTopicScreen.mockImplementation((screen) => {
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
    expect(requestReplyLocation).not.toHaveBeenCalled();
  });
});
