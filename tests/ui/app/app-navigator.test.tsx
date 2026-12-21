import { testForumUser, createTestTopic } from '../../helpers/topicFixtures';
import { nativeHostMocks } from '../nativeHostMocks';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { cleanup } from '@testing-library/react-native';
import { CommonActions, DefaultTheme, useIsFocused, useScrollToTop } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  BackHandler,
  Dimensions,
  Linking,
  NativeModules,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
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
  navigateMainTab,
  navigationRef,
  openLinuxDoCreditRoute,
  openLinuxDoStoreRoute,
  openNodeSeekCreditsRoute,
  openNotificationsRoute,
  pushTopicRoute,
  pushUserRoute
} from '@/app/appNavigation';
import { TopicRouteBackBoundary, useTopicSelectionBackReport } from '@/features/topic/useTopicRouteBeforeRemove';
import type { Topic, UserReference } from '@/domain/forum/models';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { OriginalImageUpgradeBoundary, useOriginalImageUpgradeEnabled } from '@/platform/media/originalImageLoading';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { Screen } from '@/ui/navigation/types';
import type { MoreBadgeState } from '@/ui/navigation/moreBadge';
import { NavigationBackdropTarget } from '@/ui/navigation/NavigationGlass';
import { createTheme, fontFamilyValue } from '@/ui/theme/tokens';
import { pressLabels, act, fireEvent, render, waitFor, within } from '../render';
import { createAppStyles } from '@/app/styles';
import { expectLabels, expectTexts } from '../checks';

jest.mock('react-native-screens/src/fabric/NativeScreensModule', () => ({
  __esModule: true,
  default: { startRetainedFeedReturn: jest.fn() }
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
      <Pressable accessibilityLabel="打开收藏" onPress={() => navigationRef.navigate('Library')}>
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
  moreBadgeState,
  moreHasBadge = false,
  onReady = jest.fn(),
  onScreenChange = jest.fn()
}: {
  moreBadgeState?: MoreBadgeState;
  moreHasBadge?: boolean;
  onReady?: () => void;
  onScreenChange?: (screen: Screen, routeKey: string) => void;
}) {
  return (
    <AppNavigator
      moreBadgeState={moreBadgeState ?? (moreHasBadge ? 'update' : 'none')}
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

async function renderNavigator(moreHasBadge = false) {
  const view = await render(<Navigator moreHasBadge={moreHasBadge} />);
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

  it('enables foreground work when navigation opens a topic before Feed has settled', async () => {
    function Harness() {
      const lifecycle = useAppLifecycleRuntime();
      return (
        <>
          <Text testID="startup-readiness">
            {JSON.stringify([
              lifecycle.getCurrentScreen(),
              lifecycle.initialForegroundReady,
              lifecycle.feedContentReady
            ])}
          </Text>
          <Navigator onScreenChange={lifecycle.onScreenChange} />
        </>
      );
    }
    const view = await render(<Harness />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    const readiness = () => JSON.parse(view.getByTestId('startup-readiness').props.children);
    expect(readiness().slice(1)).toEqual([false, false]);
    await act(async () => {
      pushTopicRoute({ topic: topicA });
    });
    await waitFor(() => expect(readiness()).toEqual(['topic', true, false]));
    await act(async () => {
      navigateMainTab('feed');
    });
    expect(readiness()[1]).toBe(true);
  });
  it('switches the retained Android tabs without starting instant native animations', async () => {
    const timing = jest.spyOn(Animated, 'timing');
    const instantAnimations = () =>
      timing.mock.calls.filter(([, config]) => config.useNativeDriver && config.duration === 0).length;
    try {
      const view = await renderNavigator();
      timing.mockClear();

      await fireEvent.press(view.getByTestId('main-tab-search'));
      expect(view.getByText('搜索 focused')).toBeTruthy();
      const cold = instantAnimations();
      timing.mockClear();

      await fireEvent.press(view.getByTestId('main-tab-feed'));
      expect(view.getByText('首页 focused')).toBeTruthy();
      expect({ cold, warm: instantAnimations() }).toEqual({ cold: 0, warm: 0 });
    } finally {
      timing.mockRestore();
    }
  });

  it('mounts only the visible Android tab content when the button draws its own icon', async () => {
    const view = await renderNavigator();
    const tab = view.getByTestId('main-tab-feed');
    expect(within(tab).getByText('首页')).toBeTruthy();
    expect(tab.queryAll((node) => StyleSheet.flatten(node.props.style)?.display === 'none')).toHaveLength(0);
  });

  it('publishes both warm feed and search routes without committing the shared runtime again', async () => {
    const commit = jest.fn();
    let lifecycle!: ReturnType<typeof useAppLifecycleRuntime>;
    function Harness() {
      const current = useAppLifecycleRuntime();
      useEffect(() => {
        lifecycle = current;
        commit();
      });
      return <Navigator onScreenChange={current.onScreenChange} />;
    }

    const view = await render(<Harness />);
    await waitFor(() => expect(view.getByText('首页 focused')).toBeTruthy());
    await act(async () => lifecycle.onFeedInitialContentReady());
    commit.mockClear();

    await fireEvent.press(view.getByTestId('main-tab-search'));
    await waitFor(() => expect(view.getByText('搜索 focused')).toBeTruthy());
    expect(lifecycle.getCurrentScreen()).toBe('search');
    await fireEvent.press(view.getByTestId('main-tab-feed'));
    await waitFor(() => expect(view.getByText('首页 focused')).toBeTruthy());
    expect(lifecycle.getCurrentScreen()).toBe('feed');
    expect(commit).not.toHaveBeenCalled();
  });

  function bottomBar(view: Awaited<ReturnType<typeof render>>) {
    let bar = view.getByTestId('main-tab-feed').parent;
    while (bar && StyleSheet.flatten(bar.props.style)?.paddingBottom === undefined) {
      bar = bar.parent;
    }
    return bar;
  }

  it('keeps the tab row aligned to physical pixels when Android display density changes', async () => {
    const original = Dimensions.get('window');
    try {
      Dimensions.set({ window: { ...original, width: 320, scale: 440 / 160 } });
      const view = await renderNavigator();
      expect(bottomBar(view)).toHaveStyle({ paddingHorizontal: 28 / (440 / 160) });

      await act(() => Dimensions.set({ window: { ...original, width: 320, scale: 420 / 160 } }));
      expect(bottomBar(view)).toHaveStyle({ paddingHorizontal: 26 / (420 / 160) });
    } finally {
      await act(() => Dimensions.set({ window: original }));
    }
  });

  it.each([
    [0, 8],
    [24, 24],
    [48, 48]
  ])('uses a readable tab bar bottom gap with a %i dp system inset', async (bottom, paddingBottom) => {
    const view = await render(
      <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom, left: 0 }}>
        <Navigator />
      </SafeAreaInsetsContext.Provider>
    );

    expect(bottomBar(view)).toHaveStyle({ paddingBottom });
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

  it('renders one laid-out label per tab alongside the icon layers', async () => {
    const view = await renderNavigator();
    const label = within(view.getByTestId('main-tab-search'));
    expect(label.getAllByText('搜索', { includeHiddenElements: true })).toHaveLength(1);
    expect(label.getByText('搜索')).toHaveStyle({
      fontFamily: 'WzNotoSansSC',
      fontSize: 10,
      lineHeight: 14,
      includeFontPadding: false
    });
    await fireEvent.press(view.getByTestId('main-tab-search'));
    expect(label.getAllByText('搜索', { includeHiddenElements: true })).toHaveLength(1);
    expect(label.getByText('搜索')).toHaveStyle({ fontWeight: '600' });
  });

  it('keeps the clock and native callbacks usable without recording every navigation frame', async () => {
    const clock = jest.spyOn(performance, 'now');
    const measure = jest.spyOn(nativeHostMocks.view, 'measure');
    try {
      const view = await renderNavigator();
      expect(clock).toHaveBeenCalled();
      expect(measure).toHaveBeenCalled();
      await view.unmount();
    } finally {
      measure.mockRestore();
      clock.mockRestore();
    }
    const animator = NativeModules.NativeAnimatedModule;
    const animation = Promise.withResolvers<{ finished: boolean }>();
    animator.startAnimatingNode(1, 2, { type: 'frames', frames: [1], toValue: 1 }, animation.resolve);
    await expect(animation.promise).resolves.toEqual({ finished: true });
    expect({
      clockReturnsTime: Number.isFinite(performance.now()),
      recordingClock: jest.isMockFunction(performance.now),
      recordingLayout: jest.isMockFunction(nativeHostMocks.view.measure),
      recordingAnimation: jest.isMockFunction(animator.startAnimatingNode)
    }).toEqual({ clockReturnsTime: true, recordingClock: false, recordingLayout: false, recordingAnimation: false });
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
    const home = jest.mocked(NativeScreens!.startRetainedFeedReturn!);
    home.mockClear();
    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    const leaving = navigationRef.getCurrentRoute()!.key;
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
    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    await act(async () => navigationRef.goBack());
    expectTexts(view, '搜索 focused');
    expect(home.mock.calls).toEqual([]);
  });

  it('blurs each focused tab behind the same bottom bar and reuses its content when returning', async () => {
    const view = await renderNavigator();
    const targets = new Map<string, unknown>();
    for (const route of ['feed', 'search', 'notifications', 'more', 'notifications', 'search', 'more', 'feed']) {
      await fireEvent.press(view.getByTestId(`main-tab-${route}`));
      const glass = view.getByTestId('navigation-glass');
      expect(glass.props.blurMethod).toBe('dimezisViewport');
      const target: unknown = glass.props.blurTarget?.current;
      expect(target).toBeTruthy();
      if (targets.has(route)) expect(Object.is(target, targets.get(route))).toBe(true);
      else {
        expect([...targets.values()].indexOf(target)).toBe(-1);
        targets.set(route, target);
      }
    }
  });

  it('keeps four primary tabs and returns from the collection to the same More instance', async () => {
    const view = await renderNavigator();
    expect(view.getAllByTestId(/^main-tab-/).map((tab) => tab.props.testID)).toEqual([
      'main-tab-feed',
      'main-tab-search',
      'main-tab-notifications',
      'main-tab-more'
    ]);
    await fireEvent.press(view.getByTestId('main-tab-more'));
    await fireEvent.changeText(view.getByLabelText('我的状态'), '保留我的状态');
    const moreKey = navigationRef.getCurrentRoute()!.key;
    await fireEvent.press(view.getByLabelText('打开收藏'));
    expect(navigationRef.getCurrentRoute()?.name).toBe('Library');
    expect(view.getByText('收藏页面')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('收藏状态'), '收藏筛选');
    await act(async () => pushTopicRoute({ topic: topicA }));
    await act(async () => navigationRef.goBack());
    expect(view.getByLabelText('收藏状态').props.value).toBe('收藏筛选');
    await act(async () => navigationRef.goBack());
    expect(navigationRef.getCurrentRoute()?.key).toBe(moreKey);
    expect(view.getByLabelText('我的状态').props.value).toBe('保留我的状态');
    await fireEvent.press(view.getByTestId('main-tab-notifications'));
    expect(view.getByText('消息页面')).toBeTruthy();
    expect(navigationRef.getRootState()?.routes).toHaveLength(1);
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

  it.each<[MoreBadgeState, string, string]>([
    ['none', '我的', '消息'],
    ['update', '我的，有可用更新', '消息'],
    ['messages', '我的', '消息，有新消息'],
    ['both', '我的，有可用更新', '消息，有新消息']
  ])(
    'keeps %s update and unread badges on their own destinations',
    async (moreBadgeState, moreLabel, messagesLabel) => {
      const view = await render(<Navigator moreBadgeState={moreBadgeState} />);

      expect(view.getByTestId('main-tab-more')).toHaveAccessibleName(moreLabel);
      expect(view.getByTestId('main-tab-notifications')).toHaveAccessibleName(messagesLabel);
    }
  );

  it('renders Android tabs without the navigator placeholder icon', async () => {
    const view = await render(<Navigator />);

    for (const [name, label] of [
      ['feed', '首页'],
      ['search', '搜索'],
      ['notifications', '消息'],
      ['more', '我的']
    ] as const) {
      const tab = within(view.getByTestId(`main-tab-${name}`));
      expect(tab.getAllByText(label)).toHaveLength(1);
      expect(tab.queryAllByText('⏷', { includeHiddenElements: true })).toHaveLength(0);
    }
  });

  it('updates the rendered unread badge without removing an update badge or resetting the active tab', async () => {
    const view = await render(<Navigator moreBadgeState="both" />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    const badge = (destination: 'notifications' | 'more') =>
      within(view.getByTestId(`main-tab-${destination}`)).queryByTestId('tab-badge');
    expect(badge('notifications')).toBeVisible();
    expect(badge('more')).toBeVisible();
    await fireEvent.press(view.getByTestId('main-tab-notifications'));
    await fireEvent.changeText(view.getByLabelText('消息状态'), 'keep-message-state');
    const routeKey = navigationRef.getCurrentRoute()!.key;

    await view.rerender(<Navigator moreBadgeState="update" />);
    expectLabels(view, '消息', '我的，有可用更新');
    expect(badge('notifications')).toBeNull();
    expect(badge('more')).toBeVisible();

    for (const [state, unread] of [
      ['none', false],
      ['messages', true],
      ['none', false]
    ] as const) {
      await view.rerender(<Navigator moreBadgeState={state} />);
      if (unread) expect(badge('notifications')).toBeVisible();
      else expect(badge('notifications')).toBeNull();
      expect(badge('more')).toBeNull();
      expect(navigationRef.getCurrentRoute()?.key).toBe(routeKey);
      expect(view.getByLabelText('消息状态').props.value).toBe('keep-message-state');
    }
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

    await act(async () => expect(openNotificationsRoute('linuxdo')).toBe(true));
    await waitFor(() => expect(view.getByText('消息页面')).toBeTruthy());
    expect(navigationRef.getCurrentRoute()).toMatchObject({ name: 'notifications', params: { source: 'linuxdo' } });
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

  it('ignores a queued notification settings press after its tab loses focus', async () => {
    const view = await renderNavigator();
    await act(async () => expect(openNotificationsRoute('linuxdo')).toBe(true));
    const settings = await view.findByLabelText('消息通知设置');
    const queuedPress = settings.props.onClick;
    expect(typeof queuedPress).toBe('function');

    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Topic'));
    await act(async () => {
      queuedPress({ target: 1, currentTarget: 1, nativeEvent: {} });
    });
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
  });

  it('ignores a queued Library back press after the exact Topic destination takes focus', async () => {
    const view = await renderNavigator();
    await fireEvent.press(view.getByTestId('main-tab-more'));
    const moreKey = navigationRef.getCurrentRoute()?.key;
    await fireEvent.press(view.getByLabelText('打开收藏'));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Library'));
    const libraryKey = navigationRef.getCurrentRoute()?.key;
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

  it('preserves the complete destination when pushing a Topic route', async () => {
    await renderNavigator();
    const destination: RootStackParamList['Topic'] = {
      location: { kind: 'reply', target: { floor: 155, pageHint: 16 } },
      topic: topicA
    };
    await act(async () => expect(pushTopicRoute(destination)).toBe(true));

    await waitFor(() => expect(navigationRef.getCurrentRoute()).toMatchObject({ name: 'Topic', params: destination }));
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

  it('keeps tab and native route state owned by their mounted route instances', async () => {
    const view = await renderNavigator(true);
    await fireEvent.changeText(view.getByLabelText('首页状态'), 'feed-state');
    await fireEvent.press(view.getByTestId('main-tab-search'));
    await waitFor(() => expect(view.getByText('搜索页面')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('搜索状态'), 'search-state');
    await fireEvent.press(view.getByTestId('main-tab-feed'));

    await waitFor(() => expect(view.getByLabelText('首页状态').props.value).toBe('feed-state'));
    await fireEvent.press(view.getByTestId('main-tab-feed'));
    await waitFor(() => expect(view.getByText('首页回顶 1')).toBeTruthy());
    await fireEvent.press(view.getByTestId('main-tab-search'));
    await waitFor(() => expect(view.getByLabelText('搜索状态').props.value).toBe('search-state'));
    expect(view.getByLabelText('我的，有可用更新')).toBeTruthy();

    await act(async () => expect(pushTopicRoute({ topic: topicA })).toBe(true));
    await waitFor(() => expect(view.getByText('Topic A')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('A草稿'), 'draft-a');
    await fireEvent.changeText(view.getByLabelText('A筛选'), 'author');
    await fireEvent.changeText(view.getByLabelText('A滚动'), '480');
    await pressLabels(view, '提交本地内容', '打开 Topic B');
    await waitFor(() => expect(view.getByText('Topic B')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('B草稿'), 'draft-b');

    await act(async () => navigationRef.goBack());
    await waitFor(() => {
      expect(view.getByLabelText('A草稿').props.value).toBe('draft-a');
      expect(view.getByLabelText('A筛选').props.value).toBe('author');
      expect(view.getByLabelText('A滚动').props.value).toBe('480');
      expect(view.getByText('A submitted visible')).toBeTruthy();
    });

    await fireEvent.press(view.getByLabelText('打开用户'));
    await waitFor(() => expect(view.getByText('用户详情页面 alice')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('7用户筛选'), 'replies');
    await fireEvent.changeText(view.getByLabelText('7用户滚动'), '320');
    await fireEvent.press(view.getByLabelText('打开用户 B'));
    await waitFor(() => expect(view.getByText('用户详情页面 bob')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('8用户筛选'), 'topics-b');
    await act(async () => navigationRef.goBack());
    await waitFor(() => {
      expect(view.getByLabelText('7用户筛选').props.value).toBe('replies');
      expect(view.getByLabelText('7用户滚动').props.value).toBe('320');
    });
    await act(async () => navigationRef.goBack());
    await waitFor(() => expect(view.getByLabelText('A草稿').props.value).toBe('draft-a'));

    await fireEvent.press(view.getByLabelText('打开阅读设置'));
    await waitFor(() => expect(view.getByText('阅读设置页面')).toBeTruthy());
    await act(async () => navigationRef.goBack());
    await waitFor(() => expect(view.getByLabelText('A筛选').props.value).toBe('author'));

    await pressLabels(view, '选择正文', '打开回复框', '打开图片预览');
    await waitFor(() => {
      expectTexts(view, 'A composer open', 'A image open');
    });
    await goBackTo(view, 'A image closed', 'A composer open', 'Topic A');
    await goBackTo(view, 'A composer closed', 'Topic A', '正文已选择');
    await goBackTo(view, 'Topic A', '正文未选择');

    await act(async () => expect(pushTopicRoute({ topic: topicB })).toBe(true));

    await waitFor(() => {
      expect(view.getByText('B originals active')).toBeTruthy();
      expect(view.getByText('A originals paused', { includeHiddenElements: true })).toBeTruthy();
    });

    await act(async () => {
      navigationRef.goBack();
      expect(pushUserRoute(user)).toBe(true);
    });
    await waitFor(() => expect(view.getByText('用户详情页面 alice')).toBeTruthy());
    expect(navigationRef.getCurrentRoute()?.params).toEqual({ user });
  });
});
