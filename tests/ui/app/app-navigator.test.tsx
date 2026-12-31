import { testForumUser, createTestTopic } from '../../helpers/topicFixtures';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { cleanup } from '@testing-library/react-native';
import * as Notifications from 'expo-notifications';
import { CommonActions, DefaultTheme, useIsFocused, useScrollToTop } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Linking, Pressable, Text, TextInput, View } from 'react-native';
import NativeScreens from 'react-native-screens/src/fabric/NativeScreensModule';
import { routeLoaders } from '@/app/AppRoutes';
import { AppNavigator } from '@/app/AppNavigator';
import { AppFrame } from '@/app/AppComposition';
import { useAppBackHandler } from '@/app/useAppBackHandler';
import { AppDialog } from '@/ui/controls/appDialog';
import { useAppLifecycleRuntime } from '@/app/useAppLifecycleRuntime';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  isNativeStackScreen,
  navigateMainTab,
  navigationRef,
  openLibraryRoute,
  openLinuxDoCreditRoute,
  openLinuxDoStoreRoute,
  openNodeSeekCreditsRoute,
  openNotificationsRoute,
  pushTopicRoute,
  pushUserRoute
} from '@/app/appNavigation';
import { TopicRouteBackBoundary, useTopicSelectionBackReport } from '@/features/topic/useTopicRouteBeforeRemove';
import { createNotificationNavigation } from '@/features/notifications/notificationOpenIntent';
import type { Topic, UserReference } from '@/domain/forum/models';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { OriginalImageUpgradeBoundary, useOriginalImageUpgradeEnabled } from '@/platform/media/originalImageLoading';
import type { NotificationOpenGuard, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { NavigationBackdropTarget } from '@/ui/navigation/NavigationGlass';
import { transitionTargets } from '@/ui/navigation/transitionTargets';
import { createTheme, fontFamilyValue } from '@/ui/theme/tokens';
import { pressLabels, act, fireEvent, render, waitFor, within } from '../render';
import { createAppStyles } from '@/app/styles';
import { expectTexts } from '../checks';

jest.mock('react-native-screens/src/fabric/NativeScreensModule', () => ({
  __esModule: true,
  default: { startRetainedPop: jest.fn() }
}));

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  getLastNotificationResponse: jest.fn(() => null),
  clearLastNotificationResponse: jest.fn()
}));

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styles = createAppStyles(
  theme,
  fontFamilyValue(readerData.settings.uiFontFamily),
  readerData.settings.uiFontScale ?? 1
);
const topicA = topic('A');
const topicB = topic('B');
const user: UserReference = testForumUser('linuxdo', '7', 'alice');
const userB: UserReference = testForumUser('linuxdo', '8', 'bob');

function topic(id: string): Topic {
  return createTestTopic('linuxdo', id, { createdAt: '2026-01-01T00:00:00.000Z', replyCount: 0 });
}

const tabUpdateObserver = createContext<((label: string) => void) | null>(null);

function StatefulTab({ label }: { label: string }) {
  const observe = useContext(tabUpdateObserver);
  useEffect(() => observe?.(label), [label, observe]);
  const focused = useIsFocused();
  const [value, setValue] = useState('');
  const [scrollToTopCount, setScrollToTopCount] = useState(0);
  const scrollRef = useRef({ scrollToTop: () => setScrollToTopCount((current) => current + 1) });
  useScrollToTop(scrollRef);
  return (
    <View>
      <Text>{label}页面</Text>
      <Text>{`${label} ${focused ? 'focused' : 'inactive'}`}</Text>
      <Text>{`${label}回顶 ${scrollToTopCount}`}</Text>
      <TextInput accessibilityLabel={`${label}状态`} value={value} onChangeText={setValue} />
    </View>
  );
}

function FeedTab() {
  const active = useIsFocused();
  return (
    <NavigationBackdropTarget active={active}>
      <StatefulTab label="首页" />
    </NavigationBackdropTarget>
  );
}

function SearchTab() {
  return <StatefulTab label="搜索" />;
}

function LibraryTab() {
  return <StatefulTab label="收藏" />;
}

function MoreTab() {
  const active = useIsFocused();
  return (
    <NavigationBackdropTarget active={active}>
      <StatefulTab label="我的" />
      <Pressable accessibilityLabel="打开收藏" onPress={() => openLibraryRoute('favorites')}>
        <Text>打开收藏</Text>
      </Pressable>
    </NavigationBackdropTarget>
  );
}

function ReadingSettingsRoute() {
  return <Text>阅读设置页面</Text>;
}

function NotificationsRoute() {
  return <StatefulTab label="消息" />;
}

function CreditsRoute({ route }: NativeStackScreenProps<RootStackParamList, 'NodeSeekCredits'>) {
  return <Text>{`${route.params.currency === 'stardust' ? '星辰' : '鸡腿'}流水 ${route.params.userId}`}</Text>;
}

function StoreTestRoute({ route }: NativeStackScreenProps<RootStackParamList, 'LinuxDoStore'>) {
  return <Text>士多 {route.params.kind}</Text>;
}

function LinuxDoCreditTestRoute({ route }: NativeStackScreenProps<RootStackParamList, 'LinuxDoCredit'>) {
  return <Text>{`LDC 收支 ${route.params.userId}`}</Text>;
}

function NotificationDetailRoute() {
  return <Text>消息详情页面</Text>;
}

function NotificationSettingsRoute() {
  return <Text>消息设置页面</Text>;
}

function TopicComposerRoute() {
  return <Text>新主题编辑页</Text>;
}

function OriginalUpgradeProbe({ id }: { id: string }) {
  const enabled = useOriginalImageUpgradeEnabled();
  return <Text>{`${id} originals ${enabled ? 'active' : 'paused'}`}</Text>;
}

function StatefulTopicRoute({ navigation, route }: NativeStackScreenProps<RootStackParamList, 'Topic'>) {
  const active = useIsFocused();
  const { topic: routeTopic } = route.params;
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState('all');
  const [scrollY, setScrollY] = useState('0');
  const [submitted, setSubmitted] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
  return (
    <TopicRouteBackBoundary
      imagePreviewOpen={imagePreviewOpen}
      replyComposerOpen={composerOpen}
      closeImagePreview={() => setImagePreviewOpen(false)}
      closeReplyComposer={() => setComposerOpen(false)}
    >
      <OriginalImageUpgradeBoundary enabled={active}>
        <View>
          <SelectionBackProbe />
          <Text>{routeTopic.title}</Text>
          <TextInput accessibilityLabel={`${routeTopic.id}草稿`} value={draft} onChangeText={setDraft} />
          <TextInput accessibilityLabel={`${routeTopic.id}筛选`} value={filter} onChangeText={setFilter} />
          <TextInput accessibilityLabel={`${routeTopic.id}滚动`} value={scrollY} onChangeText={setScrollY} />
          <OriginalUpgradeProbe id={routeTopic.id} />
          <Text>{`${routeTopic.id} submitted ${submitted ? 'visible' : 'empty'}`}</Text>
          <Text>{`${routeTopic.id} composer ${composerOpen ? 'open' : 'closed'}`}</Text>
          <Text>{`${routeTopic.id} image ${imagePreviewOpen ? 'open' : 'closed'}`}</Text>
          <Pressable accessibilityLabel="打开回复框" onPress={() => setComposerOpen(true)}>
            <Text>打开回复框</Text>
          </Pressable>
          <Pressable accessibilityLabel="打开图片预览" onPress={() => setImagePreviewOpen(true)}>
            <Text>打开图片预览</Text>
          </Pressable>
          <Pressable accessibilityLabel="提交本地内容" onPress={() => setSubmitted(true)}>
            <Text>提交本地内容</Text>
          </Pressable>
          <Pressable accessibilityLabel="打开 Topic B" onPress={() => navigation.push('Topic', { topic: topicB })}>
            <Text>打开 Topic B</Text>
          </Pressable>
          <Pressable accessibilityLabel="打开用户" onPress={() => navigation.push('User', { user })}>
            <Text>打开用户</Text>
          </Pressable>
          <Pressable accessibilityLabel="打开阅读设置" onPress={() => navigation.push('ReadingSettings')}>
            <Text>打开阅读设置</Text>
          </Pressable>
        </View>
      </OriginalImageUpgradeBoundary>
    </TopicRouteBackBoundary>
  );
}

function SelectionBackProbe() {
  const report = useTopicSelectionBackReport();
  const [selected, setSelected] = useState(false);
  return (
    <Pressable
      accessibilityLabel="选择正文"
      onPress={() => {
        setSelected(true);
        report(() => {
          setSelected(false);
          report(null);
        });
      }}
    >
      <Text>{selected ? '正文已选择' : '正文未选择'}</Text>
    </Pressable>
  );
}

function StatefulUserRoute({ navigation, route }: NativeStackScreenProps<RootStackParamList, 'User'>) {
  const identity = route.params.user.id || route.params.user.username || '';
  const [filter, setFilter] = useState<string>(route.params.initialTab || 'topics');
  const [scrollY, setScrollY] = useState('0');
  return (
    <View>
      <Text>{`用户详情页面 ${route.params.user.username || route.params.user.id}`}</Text>
      <TextInput accessibilityLabel={`${identity}用户筛选`} value={filter} onChangeText={setFilter} />
      <TextInput accessibilityLabel={`${identity}用户滚动`} value={scrollY} onChangeText={setScrollY} />
      {identity === '7' ? (
        <Pressable accessibilityLabel="打开用户 B" onPress={() => navigation.push('User', { user: userB })}>
          <Text>打开用户 B</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Navigator({
  hasUpdateBadge = false,
  hasUnreadNotifications = false,
  notificationOpen,
  onReady = jest.fn(),
  onScreenChange = jest.fn()
}: {
  hasUpdateBadge?: boolean;
  hasUnreadNotifications?: boolean;
  notificationOpen?: NotificationOpenGuard;
  onReady?: () => void;
  onScreenChange?: () => void;
}) {
  return (
    <AppNavigator
      hasUpdateBadge={hasUpdateBadge}
      hasUnreadNotifications={hasUnreadNotifications}
      notificationOpen={notificationOpen}
      navigationTheme={DefaultTheme}
      FeedRouteComponent={FeedTab}
      loaders={{
        ...routeLoaders,
        TopicComposer: () => TopicComposerRoute,
        Library: () => LibraryTab,
        more: () => MoreTab,
        NotificationDetail: () => NotificationDetailRoute,
        NotificationSettings: () => NotificationSettingsRoute,
        notifications: () => NotificationsRoute,
        ReadingSettings: () => ReadingSettingsRoute,
        NetworkSettings: () => ReadingSettingsRoute,
        NodeSeekCredits: () => CreditsRoute,
        LinuxDoStore: () => StoreTestRoute,
        LinuxDoCredit: () => LinuxDoCreditTestRoute,
        search: () => SearchTab,
        Topic: () => StatefulTopicRoute,
        User: () => StatefulUserRoute
      }}
      styles={styles}
      theme={theme}
      onReady={onReady}
      onScreenChange={onScreenChange}
    />
  );
}

function DiagnosticNavigator() {
  const lifecycle = useAppLifecycleRuntime();
  return <Navigator onScreenChange={lifecycle.onScreenChange} />;
}

function DeepLinkNavigator({ linking }: { linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'> }) {
  const onReady = useAppDeepLinkNavigation(linking, undefined, {
    onDiscourseAuthRedirect: () => undefined,
    onInitialUrlRead: () => undefined
  });
  return <Navigator onReady={onReady} />;
}

async function renderNavigator() {
  const view = await render(<Navigator />);
  await waitFor(() => expect(navigationRef.isReady()).toBe(true));
  await act(async () => {
    navigateMainTab('feed');
  });
  await waitFor(() => expect(view.getByText('首页页面')).toBeTruthy());
  return view;
}

async function goBackTo(view: Awaited<ReturnType<typeof render>>, ...texts: string[]) {
  await act(async () => navigationRef.goBack());
  await waitFor(() => expectTexts(view, ...texts));
}

describe('App navigator UI state', () => {
  it('requires two Back gestures on the same uninterrupted home screen and leaves inner routes to navigation', async () => {
    const handlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
    const backListener = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, listener) => {
      handlers.add(listener);
      return { remove: () => handlers.delete(listener) };
    });
    const appEvents = jest.mocked(AppState.addEventListener);
    const previousListeners = appEvents.mock.calls.length;
    const back = (timeStamp: number) =>
      [...handlers].reverse().some((handler) => handler({ type: 'hardwareBackPress', timeStamp }));
    const closeVerification = jest.fn();
    function WithBackHandler({ ready, verifying = false }: { ready: boolean; verifying?: boolean }) {
      const lifecycle = useAppLifecycleRuntime();
      const hint = useAppBackHandler({
        routesReady: ready,
        linuxDoVerificationVisible: verifying,
        closeTopmostAccountSurface: () => {
          if (!verifying) return null;
          closeVerification();
          return 'linuxdo-panel-closed';
        },
        getCurrentScreen: lifecycle.getCurrentScreen,
        subscribeNavigation: lifecycle.subscribeNavigation
      });
      return (
        <AppFrame dark={false} styles={styles} exitHintBottom={hint ? 68 : undefined}>
          {ready && <Navigator onScreenChange={lifecycle.onScreenChange} />}
        </AppFrame>
      );
    }
    const label = '再返回一次即可退出阅坛';
    try {
      const view = await render(<WithBackHandler ready={false} />);
      await view.rerender(<WithBackHandler ready />);
      await waitFor(() => expect(navigationRef.isReady()).toBe(true));
      await act(async () => expect(back(10)).toBe(true));
      expect(view.getByText(label)).toBeTruthy();
      await fireEvent.press(view.getByTestId('main-tab-more'));
      expect(view.queryByText(label)).toBeNull();
      await fireEvent.press(view.getByLabelText('打开收藏'));
      await act(async () => {
        AppDialog.show('离开收藏？', '');
        expect(back(30)).toBe(true);
      });
      expect(navigationRef.getCurrentRoute()?.name).toBe('Library');
      expect(view.queryByText('离开收藏？')).toBeNull();
      const pageBack = jest.fn(() => true);
      const page = BackHandler.addEventListener('hardwareBackPress', pageBack);
      await view.rerender(<WithBackHandler ready verifying />);
      await act(async () => expect(back(40)).toBe(true));
      expect(closeVerification).toHaveBeenCalledTimes(1);
      expect(pageBack).not.toHaveBeenCalled();
      expect(navigationRef.getCurrentRoute()?.name).toBe('Library');
      await view.rerender(<WithBackHandler ready />);
      await act(async () => expect(back(50)).toBe(true));
      expect(pageBack).toHaveBeenCalledTimes(1);
      page.remove();
      await act(async () => expect(back(100)).toBe(true));
      expect(navigationRef.getCurrentRoute()?.name).toBe('more');
      await act(async () => expect(back(200)).toBe(true));
      expect(navigationRef.getCurrentRoute()?.name).toBe('feed');
      expect(view.queryByText(label)).toBeNull();
      await act(async () => expect(back(300)).toBe(true));
      expect(view.getByText(label)).toBeTruthy();
      const blur = appEvents.mock.calls.slice(previousListeners).find(([event]) => event === 'blur')?.[1];
      expect(blur).toBeDefined();
      await act(async () => blur?.('background'));
      expect(view.queryByText(label)).toBeNull();
      await act(async () => expect(back(400)).toBe(true));
      await act(async () => AppDialog.show('继续操作？', '仅此一次'));
      await act(async () => expect(back(500)).toBe(true));
      expect(view.queryByText('继续操作？')).toBeNull();
      expect(view.queryByText(label)).toBeNull();
      jest.useFakeTimers();
      await act(async () => expect(back(600)).toBe(true));
      await act(async () => jest.advanceTimersByTime(2000));
      expect(view.queryByText(label)).toBeNull();
      await act(async () => expect(back(2800)).toBe(true));
      // A delayed JS timer must not turn an expired native event into an exit.
      await act(async () => expect(back(4800)).toBe(true));
      await act(async () => expect(back(5300)).toBe(false));
      expect(view.queryByText(label)).toBeNull();
      await act(async () => expect(back(5500)).toBe(true));
      await view.unmount();
      expect(handlers.size).toBe(0);
    } finally {
      jest.useRealTimers();
      backListener.mockRestore();
    }
  });

  it('allows foreground checks after navigating to Search before the first Feed completes (NAV-01, NOTIFY-03)', async () => {
    const startChecks = jest.fn();
    function Startup() {
      const { initialForegroundReady, onScreenChange } = useAppLifecycleRuntime();
      useEffect(() => {
        if (initialForegroundReady) startChecks();
      }, [initialForegroundReady]);
      return <Navigator onScreenChange={onScreenChange} />;
    }
    const view = await render(<Startup />);
    await view.findByText('首页页面');
    expect(startChecks).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('main-tab-search'));
    await view.findByText('搜索页面');
    expect(startChecks).toHaveBeenCalledTimes(1);
  });

  it('defers hidden notification and account updates but keeps the feed and search live', async () => {
    const observe = jest.fn<(_label: string) => void>();
    const view = await render(
      <tabUpdateObserver.Provider value={null}>
        <Navigator />
      </tabUpdateObserver.Provider>
    );
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    for (const name of ['notifications', 'more', 'search']) {
      await fireEvent.press(view.getByTestId(`main-tab-${name}`));
    }
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await view.rerender(
      <tabUpdateObserver.Provider value={observe}>
        <Navigator />
      </tabUpdateObserver.Provider>
    );
    expect(observe).toHaveBeenCalledWith('首页');
    expect(observe).toHaveBeenCalledWith('搜索');
    expect(observe).not.toHaveBeenCalledWith('消息');
    expect(observe).not.toHaveBeenCalledWith('我的');
    await fireEvent.press(view.getByTestId('main-tab-notifications'));
    expect(observe).toHaveBeenCalledWith('消息');
  });

  it.each(['feed', 'search'] as const)(
    'keeps the departing %s bottom bar backdrop mounted while a topic covers it',
    async (route) => {
      const view = await renderNavigator();
      await fireEvent.press(view.getByTestId(`main-tab-${route}`));
      const glass = view.getByTestId('navigation-glass');
      const target: unknown = glass.props.blurTarget?.current;
      const tab = view.getByTestId(`main-tab-${route}`);
      expect(target).toBeTruthy();

      await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
      await waitFor(() => expect(view.getByText('Topic A')).toBeTruthy());

      expect(Object.is(view.getByTestId(`main-tab-${route}`, { includeHiddenElements: true }), tab)).toBe(true);
      const coveredGlass = view.getByTestId('navigation-glass', { includeHiddenElements: true });
      expect({
        sameTarget: coveredGlass.props.blurTarget?.current === target,
        sameGlass: coveredGlass === glass
      }).toEqual({ sameTarget: true, sameGlass: true });

      await act(async () => navigationRef.goBack());
      expect(Object.is(view.getByTestId('navigation-glass'), glass)).toBe(true);
      expect(Object.is(view.getByTestId('navigation-glass').props.blurTarget?.current, target)).toBe(true);
    }
  );

  it('confirms the exact home stack after Back clears the selection and the topic in order', async () => {
    const view = await renderNavigator();
    const root = navigationRef.getRootState()!.routes[0]!.key;
    const home = jest.mocked(NativeScreens!.startRetainedPop!);
    home.mockClear();
    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    const leaving = navigationRef.getCurrentRoute()!.key;
    const rootScreen = view.root?.queryAll((node) => node.props.screenId === root)[0];
    expect(rootScreen?.props.retentionAnchorID).toBe(transitionTargets.feedList);
    expect(rootScreen?.props.pixelAlignedPush).toBe('source');
    const topicScreen = view.root?.queryAll((node) => node.props.screenId === leaving)[0];
    expect(topicScreen?.props.retainPreviousScreen).toBe(true);
    expect(topicScreen?.props.hideOnRemovalID).toBe(transitionTargets.topicSvgOverlay);
    expect(topicScreen?.props.revealOnRemovalID).toBe(transitionTargets.topicSvgPoster);
    await pressLabels(view, '选择正文');
    await act(async () => navigationRef.goBack());
    expectTexts(view, 'Topic A', '正文未选择');
    expect(home.mock.calls).toEqual([]);

    await act(async () => navigationRef.goBack());
    expectTexts(view, '首页 focused');
    expect(home.mock.calls).toEqual([[leaving, root]]);

    home.mockClear();
    await act(async () => expect(pushTopicRoute({ topic: topicB })).toBe(true));
    await act(async () => navigateMainTab('search'));
    expectTexts(view, '搜索 focused');
    expect(navigationRef.getRootState()!.routes.map(({ key }) => key)).toEqual([root]);
    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    await act(async () => navigationRef.goBack());
    expectTexts(view, '搜索 focused');
    expect(home.mock.calls).toEqual([]);
  });

  it('opens account replies and the identity-bound credits page while preserving More on return', async () => {
    const view = await render(<Navigator />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    await fireEvent.press(view.getByTestId('main-tab-more'));
    await waitFor(() => expect(view.getByLabelText('我的状态')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('我的状态'), 'expanded-nodeseek');
    const returnToMore = async () => {
      await act(async () => navigationRef.goBack());
      await waitFor(() => expect(view.getByLabelText('我的状态').props.value).toBe('expanded-nodeseek'));
    };
    const visitFromMore = async (open: () => void, text: string) => {
      await act(async () => {
        open();
      });
      await waitFor(() => expect(view.getByText(text)).toBeTruthy());
      await returnToMore();
    };
    await act(async () => {
      pushUserRoute(user, 'replies');
    });
    await waitFor(() => expect(view.getByLabelText('7用户筛选').props.value).toBe('replies'));
    await returnToMore();
    await visitFromMore(() => openNodeSeekCreditsRoute({ userId: '42' }), '鸡腿流水 42');
    await visitFromMore(() => openNodeSeekCreditsRoute({ userId: '42', currency: 'stardust' }), '星辰流水 42');
    await visitFromMore(() => openLinuxDoCreditRoute({ userId: 'alice' }), 'LDC 收支 alice');
    await act(async () => openLinuxDoStoreRoute());
    await waitFor(() => expect(view.getByText('士多 catalog')).toBeTruthy());
    await returnToMore();
  });
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;

  beforeAll(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    await cleanup();
    setDiagnosticWriter(null);
  });

  afterAll(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  });

  it('isolates repeated cross-source route stacks from initial links belonging to unmounted apps', async () => {
    const pendingLinks: ReturnType<typeof Promise.withResolvers<string | null>>[] = [];
    const listeners = new Set<(event: { url: string }) => void>();
    const removeListener = jest.fn();
    const initialUrl = jest.fn(() => {
      const pending = Promise.withResolvers<string | null>();
      pendingLinks.push(pending);
      return pending.promise;
    });
    const subscribe = jest.fn((_type: 'url', listener: (event: { url: string }) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
          removeListener();
        }
      };
    });
    const linking = { addEventListener: subscribe, getInitialURL: initialUrl } as unknown as Pick<
      typeof Linking,
      'addEventListener' | 'getInitialURL'
    >;
    const sources = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'] as const;
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      for (let round = 0; round < 20; round++) {
        view = await render(<DeepLinkNavigator linking={linking} />);
        await waitFor(() => expect(navigationRef.isReady()).toBe(true));
        expect(listeners.size).toBe(1);
        expect(initialUrl).toHaveBeenCalledTimes(round + 1);
        if (round > 0) {
          await act(async () => pendingLinks[round - 1].resolve(`https://linux.do/t/stale/${90_000 + round}/3`));
        }
        expect(navigationRef.getRootState()?.routes).toHaveLength(1);
        expect(navigationRef.getCurrentRoute()?.name).toBe('feed');
        await fireEvent.changeText(view.getByLabelText('首页状态'), `feed-${round}`);
        await fireEvent.press(view.getByTestId('main-tab-search'));
        await fireEvent.changeText(view.getByLabelText('搜索状态'), `search-${round}`);

        const routeKeys: string[] = [];
        for (const [index, source] of sources.entries()) {
          const id = String(10_000 + round * sources.length + index);
          const url = {
            v2ex: `https://www.v2ex.com/t/${id}`,
            linuxdo: `https://linux.do/t/${id}`,
            nodeseek: `https://www.nodeseek.com/post-${id}-1`,
            yaohuo: `https://www.yaohuo.me/bbs-${id}.html`
          }[source];
          await act(async () => expect(pushTopicRoute({ topic: { ...topic(id), source, url } })).toBe(true));
          expect(navigationRef.getCurrentRoute()).toMatchObject({ name: 'Topic', params: { topic: { id, source } } });
          expect(navigationRef.getRootState()?.routes).toHaveLength(index + 2);
          routeKeys.push(navigationRef.getCurrentRoute()!.key);
          await fireEvent.changeText(view.getByLabelText(`${id}草稿`), `${source}-${round}`);
        }
        expect(new Set(routeKeys).size).toBe(sources.length);
        for (let index = sources.length - 1; index >= 0; index--) {
          const id = String(10_000 + round * sources.length + index);
          expect(navigationRef.getCurrentRoute()?.key).toBe(routeKeys[index]);
          expect(view.getByLabelText(`${id}草稿`).props.value).toBe(`${sources[index]}-${round}`);
          await act(async () => navigationRef.goBack());
          expect({
            round,
            source: sources[index],
            draftRemoved: view.queryByLabelText(`${id}草稿`, { includeHiddenElements: true }) === null
          }).toEqual({ round, source: sources[index], draftRemoved: true });
        }
        expect(navigationRef.getRootState()?.routes).toHaveLength(1);
        expect(view.getByLabelText('搜索状态').props.value).toBe(`search-${round}`);
        await fireEvent.press(view.getByTestId('main-tab-feed'));
        expect(view.getByLabelText('首页状态').props.value).toBe(`feed-${round}`);
        await cleanup();
        view = undefined;
        expect(listeners.size).toBe(0);
        expect(removeListener).toHaveBeenCalledTimes(round + 1);
      }
    } finally {
      await view?.unmount();
      await act(async () => pendingLinks.forEach((pending) => pending.resolve(null)));
    }
  }, 30_000);

  it('opens one draft page for repeated create navigation and returns to the original feed', async () => {
    const view = await renderNavigator();
    await fireEvent.changeText(view.getByLabelText('首页状态'), '保留首页状态');
    const originalRootKey = navigationRef.getRootState()!.routes[0]!.key;
    await act(async () => {
      navigationRef.dispatch(CommonActions.navigate('TopicComposer', { initialSource: 'nodeseek' }));
      navigationRef.dispatch(CommonActions.navigate('TopicComposer', { initialSource: 'nodeseek' }));
    });
    await waitFor(() => expect(view.getByText('新主题编辑页')).toBeTruthy());
    expect(navigationRef.getRootState()!.routes.filter((route) => route.name === 'TopicComposer')).toHaveLength(1);
    await act(async () => navigationRef.goBack());
    await waitFor(() => expect(view.getByLabelText('首页状态').props.value).toBe('保留首页状态'));
    expect(navigationRef.getRootState()!.routes).toHaveLength(1);
    expect(navigationRef.getRootState()!.routes[0]!.key).toBe(originalRootKey);
  });

  it('distinguishes same-screen topic and user navigation with stable anonymous targets', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const view = await render(<DiagnosticNavigator />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    const privateTopicA = {
      ...topicA,
      id: 'PRIVATE_TOPIC_A',
      title: 'PRIVATE_TITLE_A',
      url: 'https://private.invalid/topic/a'
    };
    const privateTopicB = {
      ...topicB,
      id: 'PRIVATE_TOPIC_B',
      title: 'PRIVATE_TITLE_B',
      url: 'https://private.invalid/topic/b'
    };
    const privateUserA = { ...user, id: 'PRIVATE_USER_ID_A', username: 'PRIVATE_USER_A' };
    const privateUserB = { ...userB, id: 'PRIVATE_USER_ID_B', username: 'PRIVATE_USER_B' };
    const routeKeys: string[] = [];
    async function captureDestination(open: () => void, text: string) {
      await act(async () => {
        open();
      });
      await waitFor(() => expect(view.getByText(text)).toBeTruthy());
      routeKeys.push(navigationRef.getCurrentRoute()!.key);
    }
    await captureDestination(
      () => pushTopicRoute({ topic: privateTopicA, location: { kind: 'reply', target: { floor: 7 } } }),
      'PRIVATE_TITLE_A'
    );
    await captureDestination(() => pushTopicRoute({ topic: privateTopicB }), 'PRIVATE_TITLE_B');
    await goBackTo(view, 'PRIVATE_TITLE_A');
    await captureDestination(() => pushUserRoute(privateUserA), '用户详情页面 PRIVATE_USER_A');
    await captureDestination(() => pushUserRoute(privateUserB), '用户详情页面 PRIVATE_USER_B');
    await goBackTo(view, '用户详情页面 PRIVATE_USER_A');
    const events = recordedEvents.filter((event) => event.operation === 'screen-change' && event.phase === 'finish');
    const topics = events.filter((event) => event.topicRef);
    expect(topics).toEqual([
      expect.objectContaining({ outcome: 'success', source: 'linuxdo', hasTargetReply: true }),
      expect.objectContaining({ outcome: 'success', source: 'linuxdo', hasTargetReply: false }),
      expect.objectContaining({ outcome: 'success', source: 'linuxdo', hasTargetReply: true })
    ]);
    expect(topics[0].topicRef).not.toBe(topics[1].topicRef);
    expect(topics[0].topicRef).toBe(topics[2].topicRef);
    const users = events.filter((event) => event.userRef);
    expect(users).toHaveLength(3);
    expect(users.every((event) => event.outcome === 'success' && event.source === 'linuxdo')).toBe(true);
    expect(users[0].userRef).not.toBe(users[1].userRef);
    expect(users[0].userRef).toBe(users[2].userRef);
    await act(async () => navigationRef.setParams({ user: privateUserA }));
    await waitFor(() =>
      expect(recordedEvents.at(-1)).toMatchObject({
        operation: 'screen-change',
        phase: 'finish',
        outcome: 'noop',
        userRef: users[0].userRef
      })
    );
    expect(JSON.stringify(recordedEvents)).not.toMatch(/PRIVATE_|https:\/\//);
    routeKeys.forEach((routeKey) => expect(JSON.stringify(recordedEvents)).not.toContain(routeKey));
  });

  it('updates the rendered unread badge without removing an update badge or resetting the active tab', async () => {
    const view = await render(<Navigator hasUpdateBadge hasUnreadNotifications />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    const badge = (destination: 'notifications' | 'more') =>
      within(view.getByTestId(`main-tab-${destination}`)).queryByTestId('tab-badge');
    expect(badge('notifications')).toBeVisible();
    expect(badge('more')).toBeVisible();
    expect(view.getByTestId('main-tab-more')).toHaveAccessibleName('我的，有可用更新');
    expect(view.getByTestId('main-tab-notifications')).toHaveAccessibleName('消息，有新消息');
    await fireEvent.press(view.getByTestId('main-tab-notifications'));
    await fireEvent.changeText(view.getByLabelText('消息状态'), 'keep-message-state');
    const routeKey = navigationRef.getCurrentRoute()!.key;

    await view.rerender(<Navigator hasUpdateBadge />);
    expect(view.getByTestId('main-tab-more')).toHaveAccessibleName('我的，有可用更新');
    expect(view.getByTestId('main-tab-notifications')).toHaveAccessibleName('消息');
    expect(badge('notifications')).toBeNull();
    expect(badge('more')).toBeVisible();

    for (const unread of [false, true, false]) {
      await view.rerender(<Navigator hasUnreadNotifications={unread} />);
      expect(view.getByTestId('main-tab-more')).toHaveAccessibleName('我的');
      expect(view.getByTestId('main-tab-notifications')).toHaveAccessibleName(unread ? '消息，有新消息' : '消息');
      if (unread) expect(badge('notifications')).toBeVisible();
      else expect(badge('notifications')).toBeNull();
      expect(badge('more')).toBeNull();
      expect(navigationRef.getCurrentRoute()?.key).toBe(routeKey);
      expect(view.getByLabelText('消息状态').props.value).toBe('keep-message-state');
    }
  });

  it.each([
    { open: ['打开图片预览'], after: ['A image closed'], back: [] },
    { open: ['打开回复框'], after: ['A composer open'], back: ['A composer closed'] },
    { open: ['选择正文'], after: ['正文未选择'], back: [] },
    {
      open: ['选择正文', '打开回复框'],
      after: ['A composer open', '正文已选择'],
      back: ['A composer closed', '正文未选择']
    },
    {
      open: ['打开回复框', '打开图片预览'],
      after: ['A image closed', 'A composer open'],
      back: ['A composer closed']
    }
  ])('ends a blocked notification tap once and allows a new tap after $open', async ({ open, after, back }) => {
    const events = captureDiagnosticEvents();
    const notify = jest.fn();
    const openSource = jest.fn(openNotificationsRoute);
    function NotificationNavigator() {
      const [navigation] = useState(() =>
        createNotificationNavigation({
          open: openSource,
          notify,
          ready: () => true,
          available: () => true
        })
      );
      useEffect(navigation.listen, [navigation]);
      return <Navigator onReady={navigation.onNavigationReady} notificationOpen={navigation.notificationOpen} />;
    }
    const view = await render(<NotificationNavigator />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    await act(() => {
      pushTopicRoute({ topic: topicA });
    });
    await pressLabels(view, ...open);
    const send = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls.at(-1)![0];
    const tap = (openReceiptId: string) =>
      act(() =>
        send({
          actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
          notification: {
            date: 1,
            request: {
              identifier: 'summary',
              trigger: null,
              content: {
                title: null,
                subtitle: null,
                body: null,
                categoryIdentifier: null,
                threadIdentifier: null,
                sound: null,
                data: { source: 'linuxdo', openReceiptId }
              }
            }
          }
        })
      );
    await tap('a'.repeat(36));
    await tap('a'.repeat(36));
    expectTexts(view, 'Topic A', ...after);
    expect(openSource).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    for (const expected of back) await goBackTo(view, 'Topic A', expected);
    await tap('b'.repeat(36));
    expect(openSource).toHaveBeenCalledTimes(2);
    expect(navigationRef.getCurrentRoute()).toMatchObject({
      name: 'notifications',
      params: { source: 'linuxdo', openReceiptId: 'b'.repeat(36) }
    });
    // This tab fixture can receive the route but never acknowledges it.
    const finishes = events.filter((event) => event.operation === 'notification-response' && event.phase === 'finish');
    expect(finishes.map((event) => event.outcome)).toEqual(['blocked', 'noop']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('opens an Android summary in the message tab and returns from settings to that tab', async () => {
    const view = await renderNavigator();

    const searchTab = view.getByTestId('main-tab-search');
    const expectNoRipple = (button: typeof searchTab) => {
      expect(button.props.nativeForegroundAndroid?.type).not.toBe('RippleAndroid');
      expect(button.props.nativeBackgroundAndroid?.type).not.toBe('RippleAndroid');
    };
    expectNoRipple(searchTab);
    expect(searchTab.props.hoverEffect).toBeUndefined();

    await act(async () => expect(openNotificationsRoute('linuxdo', 'summary')).toBe(true));
    await waitFor(() => expect(view.getByText('消息页面')).toBeTruthy());
    expect(navigationRef.getCurrentRoute()).toMatchObject({
      name: 'notifications',
      params: { source: 'linuxdo', openReceiptId: 'summary' }
    });
    expect(navigationRef.getRootState()?.routes).toHaveLength(1);
    expect(view.getByRole('heading', { name: '消息' })).toBeTruthy();

    expect(view.queryByLabelText('返回')).toBeNull();

    const settingsButton = view.getByLabelText('消息通知设置');
    expectNoRipple(settingsButton);
    await fireEvent.press(settingsButton);
    await waitFor(() => expect(view.getByText('消息设置页面')).toBeTruthy());
    const settingsHeader = view.container.queryAll(
      (node) => node.props.title === '消息通知设置' && 'hideShadow' in node.props
    )[0];
    expect(settingsHeader?.props.hideShadow).toBe(true);
    const backButton = view.getByLabelText('返回');
    expectNoRipple(backButton);
    await fireEvent.press(backButton);
    expect(navigationRef.getCurrentRoute()?.name).toBe('notifications');
  });

  it('ignores a queued Library back press after the exact Topic destination takes focus', async () => {
    const view = await renderNavigator();
    await fireEvent.press(view.getByTestId('main-tab-more'));
    const moreKey = navigationRef.getCurrentRoute()?.key;
    await fireEvent.press(view.getByLabelText('打开收藏'));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Library'));
    const libraryKey = navigationRef.getCurrentRoute()!.key;
    const library = view.root?.queryAll((node) => node.props.screenId === libraryKey)[0];
    expect(library?.props.pixelAlignedPush).toBe('target');
    expect(library?.props.retainPreviousScreen).toBeUndefined();
    const queuedPress = view.getByLabelText('返回').props.onClick;
    expect(typeof queuedPress).toBe('function');

    await act(async () =>
      expect(pushTopicRoute({ topic: topicA, location: { kind: 'reply', target: { floor: 7 } } })).toBe(true)
    );
    const opened = navigationRef.getCurrentRoute();
    expect(opened?.name).toBe('Topic');
    await act(async () => {
      queuedPress({ target: 1, currentTarget: 1, nativeEvent: {} });
    });

    expect(navigationRef.getCurrentRoute()?.key).toBe(opened?.key);
    await act(async () => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.key).toBe(libraryKey);
    await fireEvent.press(view.getByLabelText('返回'));
    expect(navigationRef.getCurrentRoute()?.key).toBe(moreKey);
  });

  it('lazily retains four tab states while exposing only the focused leaf route', async () => {
    const view = await renderNavigator();
    const tabs = [
      { route: 'feed', label: '首页' },
      { route: 'search', label: '搜索' },
      { route: 'notifications', label: '消息' },
      { route: 'more', label: '我的' }
    ];
    const expectFocusedTab = async (focusedLabel: string | null) => {
      await waitFor(() => {
        expect(isNativeStackScreen()).toBe(focusedLabel === null);
        for (const { label } of tabs) {
          const focused = label === focusedLabel;
          expect(
            view.getByText(`${label} ${focused ? 'focused' : 'inactive'}`, { includeHiddenElements: true })
          ).toBeTruthy();
          if (focused) {
            expect(view.getByLabelText(`${label}状态`).props.value).toBe(`${label}-state`);
          } else {
            expect(view.queryByText(`${label}页面`)).toBeNull();
            expect(view.queryByLabelText(`${label}状态`)).toBeNull();
          }
          expect(view.getByLabelText(`${label}状态`, { includeHiddenElements: true }).props.value).toBe(
            `${label}-state`
          );
        }
      });
    };

    expect(view.getByText('首页页面')).toBeTruthy();
    expect(view.queryByText('搜索页面', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByText('消息页面', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByText('我的页面', { includeHiddenElements: true })).toBeNull();

    for (const { route, label } of tabs) {
      await fireEvent.press(view.getByTestId(`main-tab-${route}`));
      await waitFor(() => expect(view.getByText(`${label}页面`)).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText(`${label}状态`), `${label}-state`);
    }
    for (const { route, label } of tabs) {
      await fireEvent.press(view.getByTestId(`main-tab-${route}`));
      await expectFocusedTab(label);
    }

    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    await waitFor(() => expect(view.getByText('Topic A')).toBeTruthy());
    await expectFocusedTab(null);
    await act(async () => navigationRef.goBack());
    await expectFocusedTab('我的');
  });
});
