import { authenticatedMediaLanes } from '../../helpers/media';
import { aggregateQueryPlan, queryPlan } from '../../helpers/readPlans';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { ComponentProps } from 'react';
import { NavigationContainer, CommonActions } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { AppState, Linking, Share, StyleSheet } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { navigationRef } from '@/app/appNavigation';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import { useAppTheme } from '@/app/useAppTheme';
import { sanitizeContentHtml } from '@/domain/forum/contentSanitizer';
import { topicKey } from '@/domain/forum/entityKeys';
import type { Topic, TopicDetail } from '@/domain/forum/models';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { LinuxDoPacketAuthorization } from '@/domain/session/sessionContracts';
import { LinuxDoPacketPage } from '@/features/topic/components/LinuxDoPacketPage';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { saveImageUriToLibrary } from '@/platform/media/imageSave';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { userQueryKeys } from '@/forum/userActivity';
import { createReadGateway, type TopicReadGateway } from '@/sources/readGateway';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates,
  confirmedSessionSnapshot
} from '../../helpers/accountSessions';
import { actRejectAndWait } from '../../helpers/actAndWait';
import { inactiveReadingDependencies } from '../../helpers/reading';
import { unexpectedFetch } from '../../helpers/unexpectedFetch';
import { managementHtml, managementPage, managementUrl } from '../../helpers/yaohuoTopicManagement';
import { createTestReply, createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor, pressLabels, within } from '../render';
import { expectNoCalls } from '../checks';
import { pressTogether } from './composerEvents';
import { setupTopicReads } from './topicReadFixture';

jest.mock('@/platform/media/imageSave', () => ({ saveImageUriToLibrary: jest.fn(async () => undefined) }));
jest.mock('expo-media-library', () => ({ requestPermissionsAsync: jest.fn(), saveToLibraryAsync: jest.fn() }));
let mockShowRows: () => void;
jest.mock('@shopify/flash-list', () => {
  const { createFlashListMock, reportSettledViewability } =
    require('../flashListMock') as typeof import('../flashListMock');
  const React = jest.requireActual<typeof import('react')>('react');
  return createFlashListMock({
    renderTarget: 'Cell',
    getHandle: false,
    onRender: (props) => {
      const { onLoad } = props;
      React.useLayoutEffect(() => {
        onLoad?.();
      }, [onLoad]);
      if (props.onLoad)
        mockShowRows = () => {
          props.onLayout({ nativeEvent: { layout: { height: 640 } } });

          reportSettledViewability(props, {
            viewableItems: props.data.map((item: unknown, index: number) => ({ item, index, isViewable: true }))
          });
        };
    }
  });
});
setupTopicReads();
afterEach(() => {
  jest.restoreAllMocks();
});

const topic: Topic = createTestTopic('nodeseek', '42', {
  title: 'External link topic',
  createdAt: '2026-08-20T00:00:00.000Z',
  replyCount: 0
});
const detail: TopicDetail = { ...topic, title: 'Loaded topic title', contentHtml: '<p>当前主题正文</p>', replies: [] };
const Stack = createNativeStackNavigator<RootStackParamList>();

function setup(opening: TopicDetail | null = detail, routeTopic: Topic = opening ?? topic) {
  const data = createEmptyReaderData();
  const notify = jest.fn<(message: string) => void>();
  const getTopic = jest.fn<TopicReadGateway['getTopic']>(async ({ source, id }) => {
    if (!opening || opening.source !== source || opening.id !== id) return new Promise<never>(() => {});
    return prepareTopicContent({ ...opening, replyHasMore: false, replyCompleteness: 'complete' });
  });
  const enabledSources: Topic['source'][] = ['linuxdo', 'nodeseek', 'yaohuo', 'v2ex'];
  const gateway = createReadGateway({
    ...inactiveReadingDependencies(),
    beforeRequest: async () => undefined,
    fetcher: (url, init) => runtime.fetcher(url, init),
    anonymousFetcher: unexpectedFetch,
    nodeSeekUserAgent: () => '',
    getVisibleContentSources: () => enabledSources,
    readSessionRuntimeSnapshot: (site) =>
      confirmedSessionSnapshot(site, site + ':42', runtime.account.sessionEpochs[site])
  });
  const runtime: TopicRouteRuntimeValue = {
    account: {
      getLinuxDoUserAgent: () => '',
      getNodeSeekUserAgent: () => '',
      nodeSeekUserId: null,
      readGateway: { ...gateway, getTopic },
      ensureWritableSession: async () => {
        throw new Error('Unexpected write');
      },
      isWritableSessionTicketCurrent: () => false,
      ensureNodeImageApiKey: async () => null,
      onSessionExpired: jest.fn(),
      requestAccountRecheck: jest.fn(() => undefined),
      openLogin: jest.fn(),
      reconcileAccountStatus: jest.fn(async () => undefined),
      requestReadVerification: jest.fn(async () => true),
      sessionEpochs: initialForumSessionEpochs,
      sessionViewModels: projectTestAccountSessions(createSiteSessionStates()),
      showLinuxDoVerification: jest.fn(() => undefined),
      showYaohuoLogin: jest.fn()
    },
    appActive: true,
    contentWidth: 360,
    ensureNetworkProxyReady: async () => undefined,
    getReadRouteSignal: async () => new AbortController().signal,
    fetcher: unexpectedFetch,
    networkProxyWebViewBlockMessage: '',
    nodeSeekMediaUserAgent: '',
    notify,
    enabledSources,
    reader: { commit: jest.fn(), data, dataRef: { current: data } }
  };
  const subscription = Linking.addEventListener('url', () => {});
  const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
  const linking = { addEventListener, getInitialURL: async () => null };
  function Frame({ transportIdentity = 'default', fontScale = data.settings.fontScale, active = true }) {
    const onReady = useAppDeepLinkNavigation(linking, undefined, {
      onDiscourseAuthRedirect: () => undefined,
      onInitialUrlRead: () => undefined
    });
    const { readerStyleContext } = useAppTheme({ ...data.settings, fontScale }, runtime.contentWidth);
    return (
      <ReaderStyleProvider value={readerStyleContext}>
        <ForumSessionEpochProvider
          readLanes={authenticatedMediaLanes}
          sessionEpochs={runtime.account.sessionEpochs}
          transportIdentity={transportIdentity}
        >
          <TopicRouteRuntimeProvider value={{ ...runtime, appActive: active }}>
            <NavigationContainer ref={navigationRef} onReady={onReady}>
              <Stack.Navigator screenOptions={{ headerShown: false, animation: 'none' }}>
                <Stack.Screen name="MainTabs">{() => null}</Stack.Screen>
                <Stack.Screen name="Topic" component={TopicRoute} />
                <Stack.Screen name="User">{() => null}</Stack.Screen>
                <Stack.Screen name="LinuxDoStore">{() => null}</Stack.Screen>
                <Stack.Screen name="ReadingSettings">{() => null}</Stack.Screen>
              </Stack.Navigator>
            </NavigationContainer>
          </TopicRouteRuntimeProvider>
        </ForumSessionEpochProvider>
      </ReaderStyleProvider>
    );
  }
  async function mount(
    props: ComponentProps<typeof Frame> = {},
    params: Omit<RootStackParamList['Topic'], 'topic'> = {}
  ) {
    const view = await render(<Frame {...props} />, { wrapper: QueryTestWrapper });
    await act(() => navigationRef.navigate('Topic', { topic: routeTopic, ...params }));
    if (opening) await view.findByTestId(`topic-screen-${routeTopic.source}-${routeTopic.id}`);
    const [[, onUrl]] = addEventListener.mock.calls;
    return { view, onUrl, update: (next: ComponentProps<typeof Frame> = {}) => view.rerender(<Frame {...next} />) };
  }
  return { runtime, notify, mount, getTopic };
}

type View = Awaited<ReturnType<typeof render>>;
const linuxdo = { ...detail, ...createTestTopic('linuxdo', '42', {}) };
function openShare(view: View) {
  return pressLabels(view, '更多操作', '分享');
}

function renderPacketPage(overrides: Partial<ComponentProps<typeof LinuxDoPacketPage>> = {}) {
  return render(
    <LinuxDoPacketPage url="https://hb.lafi.sh/" username="reader" blockMessage="" onClose={jest.fn()} {...overrides} />
  );
}

function packetSession(view: Awaited<ReturnType<typeof render>>) {
  return view.getByTestId('linuxdo-packet-session', { includeHiddenElements: true });
}

function replyToPacketProbe(
  view: Awaited<ReturnType<typeof render>>,
  data: 'matching' | 'mismatch' | 'http:403',
  url?: string
) {
  const session = packetSession(view);
  return fireEvent(session, 'message', { nativeEvent: { url: url ?? session.props.source.baseUrl, data } });
}

it('starts a restored Yaohuo check on a cold Topic link only while the route is active', async () => {
  const { runtime, mount } = setup(null, createTestTopic('yaohuo', '42', {}));
  runtime.account.sessionViewModels.yaohuo.restoredAccountPending = true;
  const { update } = await mount({ active: false });
  expect(runtime.account.reconcileAccountStatus).not.toHaveBeenCalled();
  await update();
  await update();
  expect(runtime.account.reconcileAccountStatus).toHaveBeenCalledTimes(1);
  expect(runtime.account.reconcileAccountStatus).toHaveBeenCalledWith('yaohuo', 'initial');
  expect(runtime.account.showYaohuoLogin).not.toHaveBeenCalled();
});

it.each([true, false])(
  'offers linux.do owner editing only on public openings (private %s, WRITE-02)',
  async (isPrivateMessage) => {
    const owner = testForumUser('linuxdo', 'alice', 'alice');
    const { mount, runtime } = setup({ ...linuxdo, isPrivateMessage, authorId: owner.id, canEdit: true });
    runtime.account.sessionViewModels = projectTestAccountSessions(
      createSiteSessionStates({ linuxdo: createLoggedInSession('linuxdo', { currentUser: owner }) })
    );
    const { view } = await mount();
    await fireEvent.press(view.getByLabelText('更多操作'));
    expect(Boolean(view.queryByText('编辑帖子'))).toBe(!isPrivateMessage);
  }
);

it('drops the cached opening, replies and list entry only after a confirmed Yaohuo deletion (WRITE-07)', async () => {
  const owner = testForumUser('yaohuo', '42', 'alice');
  const opening = {
    ...detail,
    ...createTestTopic('yaohuo', managementPage.topicId, {}),
    authorId: owner.id,
    yaohuoManagement: managementPage
  };
  const { mount, runtime, notify } = setup(opening);
  runtime.account.sessionViewModels = projectTestAccountSessions(
    createSiteSessionStates({ yaohuo: createLoggedInSession('yaohuo', { currentUser: owner }) })
  );
  runtime.account.ensureWritableSession = async () => ({ source: 'yaohuo', identityKey: 'yaohuo:42', sessionEpoch: 0 });
  runtime.account.isWritableSessionTicketCurrent = () => true;
  runtime.fetcher = async (url, init) => {
    if (url === managementUrl) return new Response(managementHtml());
    if (url.includes('/bbs/book_view_del.aspx?'))
      return new Response('<body><div>温馨提示</div><div>已删除</div><a>返回</a><a>返回首页</a></body>');
    return unexpectedFetch(url, init);
  };
  const plan = runtime.account.readGateway.getReadPlan('yaohuo', 'topic');
  const key = forumQueryKeys.topic(plan, opening.id);
  const replies = forumQueryKeys.replies(key, 'oldest', plan.cacheScope, 'visit');
  const feed = forumQueryKeys.feed(aggregateQueryPlan('feed'));
  const user = userQueryKeys.lane(
    userQueryKeys.profile(queryPlan('yaohuo', 'user-profile'), { id: owner.id }),
    'topics'
  );
  const other = createTestTopic('nodeseek', opening.id, {});
  appQueryClient.setQueryData(replies, { pages: [{ items: [], position: { kind: 'start' } }] });
  appQueryClient.setQueryData(feed, { pages: [{ items: [other, opening] }], pageParams: [1] });
  appQueryClient.setQueryData(user, { pages: [{ items: [opening], nextCursor: null }], pageParams: [null] });
  const { view } = await mount();
  await fireEvent.press(view.getByLabelText('更多操作'));
  await fireEvent.press(await view.findByText('删除帖子'));
  expect(appQueryClient.getQueryData(key)).toBeDefined();
  await fireEvent.press(view.getByLabelText('确认删除'));
  await waitFor(() => expect(notify).toHaveBeenCalledWith('帖子已删除'));
  expect(navigationRef.getCurrentRoute()?.name).toBe('MainTabs');
  expect(appQueryClient.getQueryData(key)).toBeUndefined();
  expect(appQueryClient.getQueryData(replies)).toBeUndefined();
  expect(appQueryClient.getQueryData(feed)).toMatchObject({ pages: [{ items: [other] }] });
  expect(appQueryClient.getQueryData(user)).toMatchObject({ pages: [{ items: [], nextCursor: null }] });
});

it('keeps a topic image through a proxy change and closes it when the source session changes', async () => {
  const oldUri = 'https://example.invalid/first-account-picture.png';
  const currentUri = 'https://example.invalid/current-account-picture.png';
  const { runtime, mount } = setup({
    ...detail,
    contentHtml: '<p><a href="' + oldUri + '">旧图</a><a href="' + currentUri + '">新图</a></p>'
  });
  const { view, update } = await mount();
  await fireEvent.press(view.getByText('旧图'));
  expect(view.getByLabelText('保存图片')).toBeTruthy();
  await update({ transportIdentity: 'rotated' });
  expect(view.getByLabelText('保存图片')).toBeTruthy();
  runtime.account.sessionEpochs = { ...initialForumSessionEpochs, nodeseek: 1 };
  await update({ transportIdentity: 'rotated' });
  expect(view.queryByLabelText('保存图片')).toBeNull();
  expect(saveImageUriToLibrary).not.toHaveBeenCalled();

  await fireEvent.press(await view.findByText('新图'));
  await fireEvent.press(view.getByLabelText('保存图片'));
  expect(saveImageUriToLibrary).toHaveBeenCalledTimes(1);
  expect(jest.mocked(saveImageUriToLibrary).mock.calls[0]?.[0]).toBe(currentUri);
  await act(() => navigationRef.navigate('ReadingSettings'));
  expect(view.queryByLabelText('保存图片', { includeHiddenElements: true })).toBeNull();
  await act(() => navigationRef.goBack());
  expect(view.queryByLabelText('保存图片')).toBeNull();
});

describe('Topic Route external links', () => {
  it('ignores a queued same-topic floor link after a warm deep link and still locates the floor on return', async () => {
    const linkTitle = '打开本主题3楼';
    const opening = {
      ...detail,
      contentHtml: '<p><a class="forum-floor-link" href="https://www.nodeseek.com/post-42-1#3">打开本主题3楼</a></p>'
    };
    const { runtime, mount } = setup(opening);
    const getReplies = jest.spyOn(runtime.account.readGateway, 'getReplies').mockRejectedValue(new Error('offline'));
    const { view, onUrl } = await mount({}, { location: { kind: 'reply', target: { floor: 5 } } });
    const targets = () => getReplies.mock.calls.map(([request]) => request.position);
    const initial = { kind: 'target', target: { floor: 5 } };
    const link = { kind: 'target', target: { floor: 3, pageHint: 1 } };
    await waitFor(() => expect(targets()).toEqual([initial]));
    const press = () => fireEvent.press(view.getByText(linkTitle));
    await press();
    await waitFor(() => expect(targets()).toEqual([initial, link]));
    await press();
    await waitFor(() => expect(targets()).toEqual([initial, link, link]));
    await act(async () => {
      onUrl({ url: 'https://linux.do/t/176543' });
      expect(navigationRef.getCurrentRoute()?.params).toMatchObject({ topic: { id: '176543' } });
      await fireEvent.press(view.getByText(linkTitle, { includeHiddenElements: true }));
    });
    expect(targets()).toEqual([initial, link, link]);

    await act(() => navigationRef.goBack());
    await press();
    await waitFor(() => expect(targets()).toEqual([initial, link, link, link]));
  });

  it.each(['分享链接', '复制链接'] as const)(
    'ignores a queued %s after a warm deep link and still works on return',
    async (label) => {
      const share = jest
        .spyOn(Share, 'share')
        .mockResolvedValue({ action: Share.dismissedAction, activityType: undefined });
      const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
      const { view, onUrl } = await setup().mount();
      await openShare(view);
      expect(view.getByRole('button', { name: label })).toBeTruthy();
      await act(async () => {
        onUrl({ url: 'https://linux.do/t/176543' });
        expect(navigationRef.getCurrentRoute()?.params).toMatchObject({ topic: { id: '176543' } });
        await fireEvent.press(view.getByRole('button', { name: label, includeHiddenElements: true }));
      });
      expectNoCalls({ share, copy });
      expect(view.queryByText('链接已复制', { includeHiddenElements: true })).toBeNull();

      await act(() => navigationRef.goBack());
      await openShare(view);
      await fireEvent.press(view.getByRole('button', { name: label }));
      if (label === '分享链接') {
        expect(share.mock.calls).toEqual([
          [{ title: detail.title, message: `${detail.title}\n${detail.url}`, url: detail.url }]
        ]);
        expect(copy).not.toHaveBeenCalled();
      } else {
        expect(copy.mock.calls).toEqual([[detail.url]]);
        expect(share).not.toHaveBeenCalled();
      }
    }
  );

  it('[NAV-02] opens short Yaohuo profile links and returns to the same topic', async () => {
    const opening = {
      ...detail,
      ...createTestTopic('yaohuo', '42', {}),
      contentHtml: sanitizeContentHtml(
        '<p><a href="/userinfo?userid=7">短址</a><a href="https://www.yaohuo.me/bbs/userinfo?touserid=8">完整地址</a></p>',
        'https://www.yaohuo.me/'
      )
    };
    const { view } = await setup(opening).mount();
    const key = navigationRef.getCurrentRoute()?.key;
    for (const [label, id] of [
      ['短址', '7'],
      ['完整地址', '8']
    ]) {
      await fireEvent.press(view.getByText(label));
      expect(navigationRef.getCurrentRoute()).toMatchObject({
        name: 'User',
        params: { user: { source: 'yaohuo', id } }
      });
      await act(() => navigationRef.goBack());
      expect(navigationRef.getCurrentRoute()?.key).toBe(key);
    }
  });

  it.each([false, true])(
    '[USER-01] resolves the 36th NodeSeek reply candidate unless ambiguous (%s)',
    async (conflict) => {
      const replies = Array.from({ length: 36 }, (_, index) => ({
        ...createTestReply(index + 1, index === 35 || (conflict && index === 1) ? 'target' : 'other', '<p>正文</p>'),
        authorId: String(index + 1)
      }));
      const { view } = await setup({
        ...detail,
        replies,
        contentHtml: sanitizeContentHtml('<p><a href="/member?t=target">作者资料</a></p>', 'https://www.nodeseek.com/')
      }).mount();
      await fireEvent.press(view.getByText('作者资料'));
      expect(navigationRef.getCurrentRoute()).toMatchObject({
        name: 'User',
        params: {
          user: {
            source: 'nodeseek',
            username: 'target',
            url: conflict ? 'https://www.nodeseek.com/member?t=target' : 'https://www.nodeseek.com/space/36'
          }
        }
      });
    }
  );

  it('opens an LD 士多 product in the native stack only for a focused linux.do post', async () => {
    const browser = jest.spyOn(WebBrowser, 'openBrowserAsync').mockRejectedValue(new Error('test only'));
    const { view } = await setup({
      ...linuxdo,
      contentHtml:
        '<p><a href="https://ldcstore.com/product/8721?from=post">商品</a><a href="https://ldcstore.com/checkout/8721">结算</a><a href="https://ldcstore.com/product/72">另一件</a></p>'
    }).mount();
    const topicKey = navigationRef.getCurrentRoute()?.key;
    await act(async () => {
      await fireEvent.press(view.getByText('商品'));
      await fireEvent.press(view.getByText('另一件', { includeHiddenElements: true }));
    });
    expect(navigationRef.getCurrentRoute()).toMatchObject({
      name: 'LinuxDoStore',
      params: { kind: 'product', productId: '8721' }
    });
    expect(browser).not.toHaveBeenCalled();
    await act(() => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.key).toBe(topicKey);
    await fireEvent.press(view.getByText('结算'));
    expect(browser).toHaveBeenCalledWith('https://ldcstore.com/checkout/8721');
  });
  it('opens the packet site in the reader and returns to the same topic when closed', async () => {
    const { view } = await setup({
      ...linuxdo,
      contentHtml: '<p><a href="https://hb.lafi.sh/">打开红包</a></p>'
    }).mount();
    const open = () => fireEvent.press(view.getByText('打开红包'));
    await open();
    expect(view.getByText('红包站')).toBeTruthy();
    await replyToPacketProbe(view, 'mismatch');
    expect(view.queryByTestId('linuxdo-packet-page', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('关闭'));
    expect(view.queryByText('红包站')).toBeNull();
    await open();
    await replyToPacketProbe(view, 'matching', 'https://hb.lafi.sh');
    expect(view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true })).toHaveProp('source', {
      uri: 'https://hb.lafi.sh/'
    });
    expect(view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true }).props.onMessage).toBeUndefined();
    expect(view.getByText('正在打开红包页…')).toBeTruthy();
    await fireEvent(view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true }), 'load', {
      nativeEvent: { url: 'https://hb.lafi.sh/' }
    });
    expect(view.queryByText('正在打开红包页…')).toBeNull();
  });

  it('refreshes only the opened packet and keeps the reader and its other cover mounted', async () => {
    const pages = ['https://hb.lafi.sh/🧧/🍎', 'https://hb.lafi.sh/🧧/🍊'];
    const contentHtml = sanitizeContentHtml(
      pages
        .map(
          (page) =>
            '<p><a href="' +
            page +
            '/?from=topic"><img alt="红包封面" width="300" height="400" src="' +
            page +
            '/🖼️.svg?tz=Asia%2FShanghai"></a></p>'
        )
        .join(''),
      'https://linux.do/'
    );
    const { mount, getTopic } = setup({ ...linuxdo, contentHtml });
    const { view } = await mount();
    await act(() => mockShowRows());
    const currentTitle = view.getByTestId('topic-opening-title');
    const browsers = (await view.findAllByTestId('linuxdo-packet-cover')).map(
      (browser) => browser.props.postMessageMock
    );
    for (const index of [0, 1]) {
      await fireEvent.press(view.getAllByRole('link', { name: '红包封面' })[index]);
      await replyToPacketProbe(view, 'matching');
      await fireEvent.press(view.getByLabelText('关闭'));
      expect(browsers.map((postMessage) => postMessage.mock.calls)).toEqual(
        index === 0 ? [[['refresh']], []] : [[['refresh']], [['refresh']]]
      );
      expect(view.getAllByTestId('linuxdo-packet-cover').map((browser) => browser.props.postMessageMock)).toEqual(
        browsers
      );

      expect(view.getByTestId('topic-opening-title')).toBe(currentTitle);
    }
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('preserves the topic behind account checks and offers a retry when the site refuses the check', async () => {
    const view = await renderPacketPage();
    expect(packetSession(view).props.containerStyle).toMatchObject({ opacity: 0 });
    await replyToPacketProbe(view, 'http:403');
    expect(view.getByText(/账号核对失败（HTTP 403）/)).toBeTruthy();
    expect(view.queryByTestId('linuxdo-packet-page', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重新加载' }));
    expect(packetSession(view)).toBeTruthy();
  });

  it('keeps the previous packet account hidden when a user cancels reconnecting', async () => {
    const preparation = Promise.withResolvers<void>();
    const lifetime = new AbortController();
    const authorization = {
      ready: preparation.promise,
      isActive: () => !lifetime.signal.aborted,
      onRevoked(listener: () => void) {
        lifetime.signal.addEventListener('abort', listener);
        return () => lifetime.signal.removeEventListener('abort', listener);
      },
      observeMount: jest.fn(),
      close: jest.fn<LinuxDoPacketAuthorization['close']>(async () => {
        lifetime.abort();
        return true;
      })
    };
    const beginAuthorization = jest
      .fn<() => typeof authorization | null>(() => null)
      .mockReturnValueOnce(authorization);
    const view = await renderPacketPage({ getUserAgent: () => 'Forum browser', beginAuthorization });
    await replyToPacketProbe(view, 'mismatch');
    const connect = view.getByLabelText('连接当前账号');
    await pressTogether(connect, connect);
    expect(beginAuthorization).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('linuxdo-packet-page', { includeHiddenElements: true })).toBeNull();
    await act(async () => preparation.resolve());
    expect(view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true }).props.userAgent).toBe(
      'Forum browser'
    );
    const navigate = view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true }).props
      .onShouldStartLoadWithRequest;
    await act(async () =>
      expect(navigate({ url: 'https://hb.lafi.sh/?authError=access_denied', isTopFrame: true })).toBe(false)
    );
    expect(view.queryByTestId('linuxdo-packet-page', { includeHiddenElements: true })).toBeNull();
    expect(authorization.close).toHaveBeenCalledWith('cancel');
    expect(view.getByText('账号连接未完成，请重试。')).toBeTruthy();
  });

  it.each([true, false])(
    'checks the packet identity again only after the same forum owner is confirmed (%s)',
    async (sameOwner) => {
      const reconciled = Promise.withResolvers<boolean>();
      const close = jest.fn<LinuxDoPacketAuthorization['close']>(() => reconciled.promise);
      const beginAuthorization = jest.fn(() => ({
        ready: Promise.resolve(),
        isActive: () => true,
        onRevoked: () => () => {},
        observeMount: jest.fn(),
        close
      }));
      const view = await renderPacketPage({ beginAuthorization });
      await replyToPacketProbe(view, 'mismatch');
      await fireEvent.press(view.getByLabelText('连接当前账号'));
      const connection = view.getByTestId('linuxdo-packet-page', { includeHiddenElements: true });
      await act(async () =>
        connection.props.onShouldStartLoadWithRequest({
          url: 'https://hb.lafi.sh/?wz_packet_connected=1',
          isTopFrame: true
        })
      );
      expect(close).toHaveBeenCalledWith('success');
      expect(view.queryByTestId('linuxdo-packet-session', { includeHiddenElements: true })).toBeNull();
      await act(async () => reconciled.resolve(sameOwner));
      expect(Boolean(view.queryByTestId('linuxdo-packet-session', { includeHiddenElements: true }))).toBe(sameOwner);
    }
  );

  it('reports a Custom Tab rejection, keeps original-site opening in the full browser, and stops native content in the background', async () => {
    const openBrowserAsync = jest
      .spyOn(WebBrowser, 'openBrowserAsync')
      .mockRejectedValue(new Error('custom tab unavailable'));
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { mount, notify } = setup({
      ...detail,
      contentHtml: '<p><a href="https://example.com/help">帮助页面</a></p>'
    });
    const { view, update } = await mount();
    const [nativeFrame] = view.container.queryAll(
      (node) => node.props.accessibilityElementsHidden === false && node.props.collapsable === false
    );
    await fireEvent.press(view.getByText('帮助页面'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('custom tab unavailable'));
    await pressLabels(view, '更多操作', '原站打开');
    expect(openBrowserAsync).toHaveBeenCalledTimes(1);
    expect(openBrowserAsync).toHaveBeenCalledWith('https://example.com/help');
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith(topic.url);
    await update({ active: false });
    expect(nativeFrame.props.accessibilityElementsHidden).toBe(true);
    expect(nativeFrame.props.collapsable).toBe(false);
    expect(view.queryByText('帮助页面')).toBeNull();
    await update();
    expect(view.getByText('帮助页面')).toBeTruthy();
  });
});

describe('Topic Route local favorites', () => {
  it.each([
    { known: true, isPrivateMessage: true },
    { known: false, isPrivateMessage: true },
    { known: false, isPrivateMessage: false }
  ])(
    'offers manual account checks and favorites only after resolving a public topic (ACCOUNT-01, $known/$isPrivateMessage)',
    async ({ known, isPrivateMessage }) => {
      const link = createTestTopic(
        'linuxdo',
        '42',
        known ? { isPrivateMessage: true } : { isSummaryPlaceholder: true as const }
      );
      const { getTopic, mount, runtime } = setup(null, link);
      runtime.account.sessionViewModels = projectTestAccountSessions(
        createSiteSessionStates({ linuxdo: createLoggedInSession('linuxdo') })
      );
      runtime.account.sessionViewModels.linuxdo.identityTrust = 'unknown';
      const pending = Promise.withResolvers<ReturnType<typeof prepareTopicContent>>();
      getTopic.mockReturnValueOnce(pending.promise);
      const { view } = await mount();
      const favorite = () => view.queryByLabelText('收藏到本机');
      const check = () => view.queryByLabelText('核对账号');
      expect(favorite()).toBeNull();
      expect(check()).toBeNull();
      await act(async () => pending.resolve(prepareTopicContent({ ...linuxdo, isPrivateMessage })));
      await view.findByTestId('topic-screen-linuxdo-42');
      expect(Boolean(favorite())).toBe(!isPrivateMessage);
      expect(Boolean(check())).toBe(!isPrivateMessage);
      expect(runtime.account.reconcileAccountStatus).not.toHaveBeenCalled();
      if (isPrivateMessage)
        expect(runtime.reader.commit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'favorite' }));
      else {
        await fireEvent.press(view.getByLabelText('核对账号'));
        expect(runtime.account.reconcileAccountStatus).toHaveBeenCalledWith('linuxdo', 'initial');
      }
    }
  );

  it('saves the loaded public topic summary without retaining its body and keeps the original toggle target', async () => {
    const source = 'linuxdo';
    const stub = {
      ...topic,
      source: 'linuxdo' as const,
      title: '主题占位',
      author: '未知作者',
      url: 'https://linux.do/t/42'
    };
    const loaded = {
      ...detail,
      ...stub,
      title: '已加载标题',
      author: '已加载作者',
      categoryId: '177',
      category: '已加载分类',
      createdAt: '2026-07-13T04:05:00.000Z',
      lastReplyAt: '2026-10-08T06:30:00.000Z',
      replyCount: 27,
      viewCount: 91
    };
    const { mount, runtime } = setup(loaded, stub);
    const { view } = await mount();
    const commands = () =>
      jest
        .mocked(runtime.reader.commit)
        .mock.calls.map(([c]) => c)
        .filter((c) => c.type === 'favorite');

    await fireEvent.press(view.getByLabelText('收藏到本机'));
    expect(commands()).toEqual([
      {
        type: 'favorite',
        topic: expect.objectContaining({
          source,
          id: stub.id,
          title: loaded.title,
          author: loaded.author,
          categoryId: loaded.categoryId,
          category: loaded.category,
          createdAt: loaded.createdAt,
          lastReplyAt: loaded.lastReplyAt,
          replyCount: loaded.replyCount,
          viewCount: loaded.viewCount,
          url: loaded.url
        }),
        enabled: true,
        at: expect.any(String)
      }
    ]);
    const [command] = commands();
    expect(command.topic).not.toHaveProperty('contentHtml');
    expect(command.topic).not.toHaveProperty('replies');
    runtime.reader.dataRef.current = {
      ...runtime.reader.dataRef.current,
      favorites: { [topicKey(stub)]: true }
    };
    await fireEvent.press(view.getByLabelText('收藏到本机'));
    expect(commands()).toHaveLength(2);
    expect(commands()[1]).toEqual(
      expect.objectContaining({
        type: 'favorite',
        topic: expect.objectContaining({ source, id: stub.id }),
        enabled: false
      })
    );
  });

  it.each([null, { ...detail, id: '43' }, { ...detail, source: 'yaohuo' as const }])(
    'keeps the route summary when detail is missing or belongs to another topic or source %#',
    async (stale) => {
      const { getTopic, mount, runtime } = setup(null);
      if (stale) getTopic.mockResolvedValueOnce(prepareTopicContent(stale));
      const { view } = await mount();
      if (stale)
        await waitFor(() =>
          expect(
            appQueryClient.getQueryData(
              forumQueryKeys.topic(runtime.account.readGateway.getReadPlan(topic.source, 'topic'), topic.id)
            )
          ).toMatchObject({ id: stale.id, source: stale.source })
        );
      await fireEvent.press(view.getByLabelText('收藏到本机'));
      expect(runtime.reader.commit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'favorite',
          topic: expect.objectContaining({ source: topic.source, id: topic.id, title: topic.title })
        })
      );
    }
  );
});

it('applies the reader font change and remounts a live cover on transport change', async () => {
  const page = 'https://hb.lafi.sh/🧧/🍎';
  const contentHtml = sanitizeContentHtml(
    '<p>字号样本</p><p><a href="' +
      page +
      '"><img alt="红包封面" width="300" height="400" src="' +
      page +
      '/🖼️.svg"></a></p>',
    'https://linux.do/'
  );
  const { mount } = setup({ ...linuxdo, contentHtml });
  const { view, update } = await mount({ transportIdentity: 'loading', fontScale: 1 });
  await act(() => mockShowRows());
  const fontSize = () => StyleSheet.flatten(view.getByText('字号样本').props.style).fontSize;
  const original = fontSize();
  const cover = await view.findByTestId('linuxdo-packet-cover');
  await update({ transportIdentity: 'applied', fontScale: 1 });
  await act(() => mockShowRows());
  expect((await view.findByTestId('linuxdo-packet-cover')).props.postMessageMock).not.toBe(cover.props.postMessageMock);
  await update({ transportIdentity: 'applied', fontScale: 1.25 });
  expect(fontSize()).toBeGreaterThan(original);
});
describe('Topic Route sharing', () => {
  it('keeps one Android link chooser until returning to the app and releases its listener on close', async () => {
    const { mount } = setup();
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction, activityType: undefined });
    const subscribe = jest.spyOn(AppState, 'addEventListener');
    const { view } = await mount();
    await openShare(view);

    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    const button = view.getByRole('button', { name: '分享链接' });
    expect(button).toBeDisabled();
    for (let press = 0; press < 3; press += 1) await fireEvent.press(button);
    expect(share).toHaveBeenCalledTimes(1);

    const subscriptionIndex = subscribe.mock.calls.findLastIndex(([event]) => event === 'change');
    const listener = subscribe.mock.calls[subscriptionIndex]?.[1];
    if (!listener) throw new Error('Missing chooser lifecycle listener');
    const subscription = subscribe.mock.results[subscriptionIndex];
    if (subscription.type !== 'return') throw new Error('Missing chooser lifecycle subscription');
    const remove = jest.spyOn(subscription.value, 'remove');
    await act(() => listener('active'));
    expect(button).toBeDisabled();
    await act(() => listener('background'));
    expect(button).toBeDisabled();
    await act(() => listener('active'));
    expect(button).toBeEnabled();
    expect(remove).toHaveBeenCalledTimes(1);

    await fireEvent.press(button);
    expect(share).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();
    const secondSubscription = subscribe.mock.results.at(-1);
    if (secondSubscription?.type !== 'return') throw new Error('Missing second chooser subscription');
    const removeSecond = jest.spyOn(secondSubscription.value, 'remove');
    await fireEvent.press(view.getAllByRole('button', { name: '关闭分享' })[0]);
    expect(removeSecond).toHaveBeenCalledTimes(1);
    expect(view.queryByRole('header', { name: '分享帖子' })).toBeNull();
    await openShare(view);
    expect(view.getByRole('button', { name: '分享链接' })).toBeEnabled();
    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    const thirdSubscription = subscribe.mock.results.at(-1);
    if (thirdSubscription?.type !== 'return') throw new Error('Missing third chooser subscription');
    const removeThird = jest.spyOn(thirdSubscription.value, 'remove');
    await view.unmount();
    expect(removeThird).toHaveBeenCalledTimes(1);
  });

  it('releases the Android chooser listener when sharing cannot launch and keeps the clipboard fallback retryable', async () => {
    const { mount, notify } = setup();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof Share.share>>>();
    const share = jest
      .spyOn(Share, 'share')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ action: Share.dismissedAction, activityType: undefined });
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const subscribe = jest.spyOn(AppState, 'addEventListener');
    const { view } = await mount();
    await openShare(view);

    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    const subscription = subscribe.mock.results.at(-1);
    if (subscription?.type !== 'return') throw new Error('Missing failed chooser subscription');
    const remove = jest.spyOn(subscription.value, 'remove');
    await actRejectAndWait(pending, () => pending.promise.catch(() => undefined), new Error('share unavailable'));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith(detail.url);
    expect(notify).toHaveBeenCalledWith('链接已复制');
    expect(view.getByRole('button', { name: '分享链接' })).toBeEnabled();
    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    expect(share).toHaveBeenCalledTimes(2);
    expect(view.getByRole('button', { name: '分享链接' })).toBeEnabled();
  });

  it('cancels the chooser listener on unmount without a late clipboard fallback', async () => {
    const { mount, notify } = setup();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof Share.share>>>();
    jest.spyOn(Share, 'share').mockReturnValue(pending.promise);
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const subscribe = jest.spyOn(AppState, 'addEventListener');
    const { view } = await mount();
    await openShare(view);
    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    const subscription = subscribe.mock.results.at(-1);
    if (subscription?.type !== 'return') throw new Error('Missing pending chooser subscription');
    const remove = jest.spyOn(subscription.value, 'remove');

    await view.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
    await actRejectAndWait(pending, () => pending.promise.catch(() => undefined), new Error('late chooser failure'));
    expect(remove).toHaveBeenCalledTimes(1);
    expectNoCalls({ copy, notify });
  });

  it('opens sharing choices, copies and shares the current link, and returns from or closes the image preview', async () => {
    const { mount } = setup();
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValueOnce(false).mockResolvedValue(true);
    const share = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: Share.dismissedAction, activityType: undefined });
    const { view } = await mount();

    await openShare(view);
    expect(view.getByRole('header', { name: '分享帖子' })).toBeTruthy();
    expect(view.queryByRole('header', { name: '正文长图' })).toBeNull();
    expectNoCalls({ share, copy });

    await fireEvent.press(view.getByRole('button', { name: '复制链接' }));
    expect(copy).toHaveBeenCalledWith(detail.url);
    expect(view.getByRole('alert')).toHaveTextContent('无法复制链接，请重试。');
    expect(view.queryByText('链接已复制')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '复制链接' }));
    expect(view.getByText('链接已复制')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '分享链接' }));
    expect(share).toHaveBeenCalledWith({
      title: detail.title,
      message: `${detail.title}\n${detail.url}`,
      url: detail.url
    });
    expect(view.getByRole('header', { name: '分享帖子' })).toBeTruthy();

    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    expect(view.queryByRole('header', { name: '分享帖子' })).toBeNull();
    expect(view.getByRole('header', { name: '正文长图' })).toBeTruthy();
    expect(within(view.getByTestId('topic-share-content')).getByText('当前主题正文')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '返回分享方式' }));
    expect(view.getByRole('header', { name: '分享帖子' })).toBeTruthy();
    expect(view.queryByRole('header', { name: '正文长图' })).toBeNull();

    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    await fireEvent.press(view.getByRole('button', { name: '关闭' }));
    expect(view.queryByRole('header', { name: '正文长图' })).toBeNull();
    expect(view.queryByRole('header', { name: '分享帖子' })).toBeNull();
    await openShare(view);
    await fireEvent.press(view.getAllByRole('button', { name: '关闭分享' })[0]);
    expect(view.queryByRole('header', { name: '分享帖子' })).toBeNull();
  });

  it('keeps copy feedback local to the active share panel while another copy is pending', async () => {
    const { mount } = setup();
    const repeated = Promise.withResolvers<boolean>();
    const copy = jest
      .spyOn(Clipboard, 'setStringAsync')
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(repeated.promise);
    const { view } = await mount();
    const pressCopy = () => fireEvent.press(view.getByRole('button', { name: '复制链接' }));
    await openShare(view);
    await pressCopy();
    expect(view.getByText('链接已复制')).toBeTruthy();
    await pressCopy();
    expect(view.getByText('链接已复制')).toBeTruthy();
    for (const name of ['分享链接', '复制链接', '生成长图']) {
      expect(view.getByRole('button', { name })).toBeDisabled();
    }
    await pressCopy();
    expect(copy).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getAllByRole('button', { name: '关闭分享' })[0]);
    await openShare(view);
    await act(async () => repeated.resolve(true));
    expect(view.queryByText('链接已复制')).toBeNull();
    expect(view.getByRole('button', { name: '复制链接' })).toBeEnabled();
  });

  it.each<{ state: string; current: TopicDetail }>([
    { state: 'empty', current: { ...detail, contentHtml: '' } },
    {
      state: 'a permission notice',
      current: {
        ...detail,
        accessRequirement: { type: 'permission', label: '需权限', detail: '暂无权限查看此内容' },
        contentHtml: '<p>暂无权限查看此内容</p>'
      }
    }
  ])('keeps link sharing available when the body is $state', async ({ current }) => {
    const { mount } = setup(current);
    const { view } = await mount();
    await openShare(view);

    expect(view.getByRole('button', { name: '分享链接' })).toBeEnabled();
    expect(view.getByRole('button', { name: '复制链接' })).toBeEnabled();
    expect(view.getByRole('button', { name: '生成长图' })).toBeDisabled();
  });

  it('enables image sharing in the already open choices when the current body finishes loading', async () => {
    const { mount, runtime, getTopic } = setup(null);
    const pending = Promise.withResolvers<ReturnType<typeof prepareTopicContent>>();
    getTopic.mockReturnValueOnce(pending.promise);
    const { view } = await mount();
    await openShare(view);
    expect(view.getByRole('button', { name: '分享链接' })).toBeEnabled();
    expect(view.getByRole('button', { name: '复制链接' })).toBeEnabled();
    expect(view.getByRole('button', { name: '生成长图' })).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    expect(view.queryByRole('header', { name: '正文长图' })).toBeNull();

    await act(async () => pending.resolve(prepareTopicContent(detail)));
    await waitFor(() => expect(view.getByRole('button', { name: '生成长图' })).toBeEnabled());

    expect(view.getByRole('header', { name: '分享帖子' })).toBeTruthy();
    expect(view.getByRole('button', { name: '生成长图' })).toBeEnabled();
    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    expect(within(view.getByTestId('topic-share-content')).getByText('当前主题正文')).toBeTruthy();
    expect(within(view.getByTestId('topic-share-content')).getByText(detail.title)).toBeTruthy();

    const key = forumQueryKeys.topic(runtime.account.readGateway.getReadPlan(topic.source, 'topic'), topic.id);
    await act(async () => {
      appQueryClient.setQueryData(key, prepareTopicContent({ ...detail, contentHtml: '<p>刷新后的正文</p>' }));
    });
    await view.findByText('刷新后的正文', { includeHiddenElements: true });
    expect(within(view.getByTestId('topic-share-content')).queryByText('刷新后的正文')).toBeNull();
    expect(within(view.getByTestId('topic-share-content')).getByText('当前主题正文')).toBeTruthy();
  });

  it.each([
    ['choices', 'focus'],
    ['choices', 'source'],
    ['image', 'session'],
    ['image', 'topic']
  ] as const)('dismisses %s after %s changes and never restores the old share surface', async (surface, change) => {
    const { mount, runtime } = setup();
    const { view, update } = await mount();
    await openShare(view);
    if (surface === 'image') await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    const title = surface === 'image' ? '正文长图' : '分享帖子';
    expect(view.getByRole('header', { name: title })).toBeTruthy();

    const nextTopic =
      change === 'topic'
        ? { ...topic, id: 'another-topic' }
        : change === 'source'
          ? { ...topic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/42' }
          : topic;
    if (change === 'focus') await act(() => navigationRef.navigate('ReadingSettings'));
    else if (change === 'session') {
      runtime.account.sessionEpochs = { ...initialForumSessionEpochs, nodeseek: 1 };
      await update();
    } else await act(() => navigationRef.dispatch(CommonActions.setParams({ topic: nextTopic })));
    expect(view.queryByRole('header', { name: title, includeHiddenElements: true })).toBeNull();

    if (change === 'focus') await act(() => navigationRef.goBack());
    else if (change === 'session') {
      runtime.account.sessionEpochs = initialForumSessionEpochs;
      await update();
    } else await act(() => navigationRef.dispatch(CommonActions.setParams({ topic })));
    expect(view.queryByRole('header', { name: '分享帖子', includeHiddenElements: true })).toBeNull();
    expect(view.queryByRole('header', { name: '正文长图', includeHiddenElements: true })).toBeNull();
  });

  it('retains the export while the app is in the background on the same topic', async () => {
    const { view, update } = await setup().mount();
    await openShare(view);
    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    const title = '正文长图';

    await update({ active: false });
    expect(view.getByRole('header', { name: title, includeHiddenElements: true })).toBeTruthy();
    await update();
    expect(view.getByRole('header', { name: title })).toBeTruthy();
  });
});
