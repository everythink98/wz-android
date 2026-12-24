import { linuxDoWebViewMessage } from '../../helpers/linuxDoWebViewMessage';
import { nativeHostMocks } from '../nativeHostMocks';
import { createTestSiteSessionViewModel, testAccountUser } from '../../helpers/accountSessions';
import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
import { pressLabels, act, fireEvent, render, waitFor } from '../render';
import React, { type ComponentProps } from 'react';
import { AppState, BackHandler, StyleSheet, Text, View, type AppStateStatus } from 'react-native';
import { LinuxDoVerifyModal } from '@/features/account/components/LinuxDoVerifyModal';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import { ShieldCheck } from 'lucide-react-native';
import type { LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import { morePanelFixture } from '../more/morePanelFixture';
import { LinuxDoLevelPanel } from '@/features/more/components/LinuxDoLevelPanel';
import { NodeSeekLoginHost } from '@/features/account/components/NodeSeekLoginHost';
import { NodeSeekAttendancePanel, NodeSeekServicesPanel } from '@/features/more/components/NodeSeekServicesPanel';
import type { NodeSeekAttendanceBoard } from '@/domain/forum/accountData';
import type { SessionSite, SiteSessionStatus } from '@/domain/session/siteSessionState';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { webViewMessage } from '../../helpers/nativeEvents';
import { expectCalledOnce, expectNoCalls, expectNoLabels, expectTexts } from '../checks';

let mockLoginWebViewProps: Record<string, any> = {};
const mockLoginWebViewMounts: (string | undefined)[] = [];
const mockInjectJavaScript = jest.fn();
const mockReload = jest.fn();
const initialAppState = AppState.currentState;
beforeEach(() => {
  mockLoginWebViewMounts.length = 0;
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
});
afterEach(() => {
  AppState.currentState = initialAppState;
  jest.restoreAllMocks();
});

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ bottom: 24, left: 0, right: 0, top: 52 })
}));

jest.mock('react-native-gesture-handler', () => {
  const ReactModule = require('react') as typeof React;
  return {
    ScrollView: require('react-native').ScrollView,
    usePanGesture: (config: Record<string, unknown>) => ({ config }),
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactModule.createElement(ReactModule.Fragment, null, children)
  };
});

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  const WebView = ReactModule.forwardRef(function MockWebView(props: Record<string, any>, ref) {
    mockLoginWebViewProps = props;
    ReactModule.useEffect(() => {
      mockLoginWebViewMounts.push(props.source?.uri);
    }, []);
    ReactModule.useImperativeHandle(ref, () => ({
      injectJavaScript: mockInjectJavaScript,
      reload: mockReload
    }));
    const button = (label: string, onPress: (() => void) | undefined) =>
      ReactModule.createElement(
        NativePressable,
        { accessibilityRole: 'button', accessibilityLabel: label, onPress },
        ReactModule.createElement(NativeText, null, label)
      );
    return ReactModule.createElement(
      NativeView,
      { testID: 'mock-login-webview' },
      ReactModule.createElement(NativeText, { testID: 'mock-login-webview-uri' }, props.source?.uri || ''),
      button('模拟 WebView 开始加载', () => props.onLoadStart?.()),
      button('模拟 WebView 加载完成', () => props.onLoadEnd?.({ nativeEvent: {} })),
      button('模拟 WebView 消息', () =>
        props.onMessage?.({ nativeEvent: { data: '{}', url: 'https://evil.example/frame' } })
      ),
      button('模拟 WebView 加载失败', () => props.onError?.({ nativeEvent: { description: '断网' } })),
      button('模拟 WebView 渲染进程退出', () => props.onRenderProcessGone?.())
    );
  });
  return { WebView };
});

const { readerData, styles, theme } = morePanelFixture();
const accountHostStyles = createAccountHostStyles(theme, resolveReaderStyleSettings(readerData.settings));

function session(site: SessionSite, status: SiteSessionStatus) {
  return createTestSiteSessionViewModel(site, {
    status,
    cookieSummary: status === 'anonymous' ? [] : ['session'],
    isVerifying: status === 'verifying',
    ...(status === 'logged-in' ? { currentUser: testAccountUser(site) } : {})
  });
}

const levelProfile: LinuxDoLevelProfile = {
  username: 'alice',
  currentLevel: 1,
  targetLevel: 2,
  source: 'summary',
  estimate: true,
  note: '数据来自本机统计',
  requirements: [
    {
      key: 'days_visited',
      label: '访问天数',
      current: 5,
      required: 10,
      met: false,
      direction: 'minimum',
      ratio: 0.5,
      displayCurrent: '5',
      displayRequired: '10',
      change: 1,
      displayChange: '较上次 +1'
    }
  ],
  activity: {
    daysVisited: 5,
    topicsEntered: 20,
    postsReadCount: 120,
    timeRead: 3660,
    likesGiven: 8,
    likesReceived: 9,
    postCount: 10,
    topicCount: 2
  },
  achievedCount: 0,
  totalCount: 1,
  fetchedAt: '2026-07-14T01:00:00.000Z'
};

function connectLimit(
  label: string,
  current: number,
  limit: Pick<
    LinuxDoLevelProfile['requirements'][number],
    'required' | 'displayRequired' | 'met' | 'ratio' | 'change' | 'displayChange'
  >
): LinuxDoLevelProfile['requirements'][number] {
  return { key: `connect:${label}`, label, current, displayCurrent: String(current), direction: 'maximum', ...limit };
}

const officialRiskProfile: LinuxDoLevelProfile = {
  ...levelProfile,
  currentLevel: 2,
  targetLevel: 3,
  source: 'connect',
  estimate: false,
  connectAccountVerified: true,
  note: '官方 Connect 页面读取到的当前状态。',
  requirements: [
    connectLimit('被举报帖子', 2, {
      required: 5,
      met: true,
      ratio: 0.4,
      displayRequired: '5',
      change: 1,
      displayChange: '较上次 +1'
    }),
    connectLimit('举报用户', 1, {
      required: 5,
      met: true,
      ratio: 0.2,
      displayRequired: '5',
      change: -1,
      displayChange: '较上次 -1'
    }),
    connectLimit('被禁言', 0, { required: 0, met: true, ratio: 0, displayRequired: '已通过' }),
    connectLimit('被封禁', 1, {
      required: 0,
      met: false,
      ratio: 1,
      displayRequired: '需为 0',
      change: 2,
      displayChange: '较上次 +2'
    })
  ],
  achievedCount: 3,
  totalCount: 4
};

function levelPanelProps(
  overrides: Partial<ComponentProps<typeof LinuxDoLevelPanel>> = {}
): ComponentProps<typeof LinuxDoLevelPanel> {
  return {
    active: true,
    busy: false,
    error: '',
    siteSession: session('linuxdo', 'logged-in'),
    profile: levelProfile,
    styles,
    onOpenLogin: jest.fn(),
    onRefresh: jest.fn(),
    ...overrides
  };
}

function dedicatedRecovery(
  phase: 'web' | 'idle' | 'result' = 'web',
  outcome: 'pending' | 'completed' | 'failed' | 'stale' | 'verification-required' = 'pending',
  kind: 'reading' | 'page' = 'reading'
) {
  return {
    phase,
    dedicated: true,
    results: phase === 'idle' ? [] : [{ kind, outcome }]
  } as const;
}

function nodeSeekLoginHint(
  url = 'https://www.nodeseek.com/',
  {
    bridgeUrl = url,
    status = 'logged-in',
    ...overrides
  }: { bridgeUrl?: string; documentKey?: string; hasChallengeMarker?: boolean; status?: string; type?: string } = {}
) {
  return webViewMessage(
    {
      type: 'nodeseek-login',
      documentKey: `${url}:1234`,
      status,
      hasChallengeMarker: false,
      ...overrides
    },
    bridgeUrl
  );
}

function nodeSeekProps(
  overrides: Partial<ComponentProps<typeof NodeSeekLoginHost>> = {}
): ComponentProps<typeof NodeSeekLoginHost> {
  return {
    checking: false,
    credentialAttempt: 3,
    credentialFillPending: false,
    credentialSaved: true,
    loading: false,
    loginFormMode: false,
    onCheck: jest.fn(),
    onClear: jest.fn(),
    onClose: jest.fn(),
    onHandleMessage: jest.fn(),
    onLoginFormMessage: () => false,
    onNavigation: () => true,
    onRequestCredentialFill: jest.fn(),
    onSetLoading: jest.fn(),
    onWebViewState: jest.fn(),
    session: session('nodeseek', 'anonymous'),
    styles: accountHostStyles,
    visible: true,
    webViewBlockMessage: '',
    webViewRef: { current: null },
    ...overrides
  };
}

function linuxDoVerifyProps(
  overrides: Partial<ComponentProps<typeof LinuxDoVerifyModal>> = {}
): ComponentProps<typeof LinuxDoVerifyModal> {
  return {
    onVerificationPageEvent: jest.fn(),
    checking: false,
    credentialAttempt: 5,
    credentialFillPending: false,
    credentialSaved: true,
    handleLinuxDoNavigation: () => true,
    linuxDoSession: session('linuxdo', 'anonymous'),
    linuxDoWebViewError: '',
    linuxDoWebViewKey: 1,
    linuxDoWebViewRef: { current: null },
    loadingLinuxDoPage: true,
    loginFormMode: false,
    mountLinuxDoWebView: true,
    onCheckLinuxDoCookie: jest.fn(),
    onClearLinuxDoCookie: jest.fn(),
    onHandleLinuxDoMessage: jest.fn(),
    onLoginFormMessage: () => false,
    onRequestCredentialFill: jest.fn(),
    onResetLinuxDoWebView: jest.fn(),
    onSetLinuxDoWebViewError: jest.fn(),
    onSetLoadingLinuxDoPage: jest.fn(),
    onShowLinuxDoPanelChange: jest.fn(),
    showLinuxDoPanel: true,
    styles: accountHostStyles,
    webViewBlockMessage: '',
    ...overrides
  };
}

function nodeSeekLogin(overrides: Parameters<typeof nodeSeekProps>[0]) {
  return <NodeSeekLoginHost {...nodeSeekProps(overrides)} />;
}

function documentError(url: string, statusCode: number) {
  return act(() => mockLoginWebViewProps.onHttpError({ nativeEvent: { url, statusCode } }));
}

describe('Account site panels', () => {
  it.each(['light', 'dark'] as const)('uses the %s surface before login documents paint', async (mode) => {
    const settings = { ...readerData.settings, theme: mode };
    const theme = createTheme(settings);
    const styles = createAccountHostStyles(theme, resolveReaderStyleSettings(settings));
    for (const site of ['nodeseek', 'linuxdo'] as const) {
      const view = await render(
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
          {site === 'linuxdo' ? (
            <LinuxDoVerifyModal {...linuxDoVerifyProps({ styles })} />
          ) : (
            <NodeSeekLoginHost {...nodeSeekProps({ styles })} />
          )}
        </ReaderStyleProvider>
      );
      expect(StyleSheet.flatten(mockLoginWebViewProps.style)).toMatchObject({
        flex: 1,
        backgroundColor: theme.surface
      });
      expect(view.root?.queryAll((node) => String(node.type) === 'Modal')[0]?.props.backdropColor).toBe(theme.surface);
      for (const name of ['填入已保存登录信息', '清除登录']) {
        expect(view.getByRole('button', { name })).toHaveStyle({ backgroundColor: 'transparent' });
      }
      expect(view.getByText('清除登录')).toHaveStyle({ color: theme.danger });
      expect(view.getByRole('button', { name: '检测登录' })).toHaveStyle({
        backgroundColor: theme.dark ? theme.primary : theme.primaryStrong
      });
      await view.unmount();
    }
  });

  it('offers both attendance modes only for a confirmed unsigned board and shows the reward after signing', async () => {
    const board: NodeSeekAttendanceBoard = {
      source: 'nodeseek',
      userId: '42',
      list: [],
      record: null,
      order: null,
      total: 0
    };
    const onCheckIn = jest.fn();
    const onRefresh = jest.fn();
    const common = { busy: false, loading: false, error: null, styles, onCheckIn, onRefresh };
    const view = await render(<NodeSeekAttendancePanel {...common} state={{ kind: 'idle' }} />);
    expectNoLabels(view, '普通签到', '随机签到');

    await view.rerender(<NodeSeekAttendancePanel {...common} board={board} state={{ kind: 'idle' }} />);
    await pressLabels(view, '普通签到', '随机签到');
    expect(onCheckIn.mock.calls).toEqual([[false], [true]]);
    expect(view.queryByLabelText('鸡腿流水')).toBeNull();
    expect(view.queryByText('签到')).toBeNull();

    const record = {
      id: '1',
      memberId: '42',
      memberName: 'Alice',
      dayId: 1455,
      gain: 0,
      createdAt: '2026-10-02T01:00:00Z'
    };
    await view.rerender(<NodeSeekAttendancePanel {...common} board={{ ...board, record }} state={{ kind: 'idle' }} />);
    expect(view.getByText('今日已签到 · 获得 0 鸡腿')).toBeTruthy();
    expect(view.getByText('今日已签到 · 获得 0 鸡腿').props.accessibilityLiveRegion).toBe('polite');
    expectNoLabels(view, '普通签到', '随机签到');
    await view.rerender(
      <NodeSeekAttendancePanel {...common} board={board} state={{ kind: 'signed', record, order: null }} />
    );
    expect(view.getByText('今日已签到 · 获得 0 鸡腿')).toBeTruthy();
    expectNoLabels(view, '普通签到', '随机签到');

    for (const state of [{ kind: 'confirmed-pending' }, { kind: 'result-unknown' }] as const) {
      const readingStatus = state.kind === 'confirmed-pending' ? '签到成功，正在读取收益…' : '正在确认签到结果…';
      await view.rerender(<NodeSeekAttendancePanel {...common} board={board} state={state} busy />);
      expect(view.getByText(readingStatus)).toBeTruthy();
      expectNoLabels(view, '普通签到', '随机签到');
      await view.rerender(<NodeSeekAttendancePanel {...common} board={board} state={state} />);
      expect(view.queryByText(readingStatus)).toBeNull();
      expectNoLabels(view, '普通签到', '随机签到', '刷新签到状态', '重试签到状态');
      expect(
        view.getByText(
          state.kind === 'confirmed-pending' ? '签到成功，收益暂时无法读取' : '签到结果暂未确认，请稍后查看'
        )
      ).toBeTruthy();
    }
    await view.rerender(
      <NodeSeekAttendancePanel
        {...common}
        error={new Error('读取失败')}
        board={board}
        state={{ kind: 'result-unknown' }}
      />
    );
    await fireEvent.press(view.getByLabelText('重试签到状态'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onCheckIn).toHaveBeenCalledTimes(2);
  });

  it('keeps a settled NodeSeek login settled across history changes', async () => {
    const onSetLoading = jest.fn();
    const view = await render(nodeSeekLogin({ onSetLoading }));
    const url = 'https://www.nodeseek.com/';
    await act(() => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } }));
    onSetLoading.mockClear();
    await act(() => mockLoginWebViewProps.onLoadStart?.({ nativeEvent: { url: url + '#here', loading: false } }));
    expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();
    expect(onSetLoading).not.toHaveBeenCalled();
  });

  it('keeps an early NodeSeek load error until a new main document starts', async () => {
    const onWebViewState = jest.fn();
    const view = await render(nodeSeekLogin({ onWebViewState }));
    const events = mockLoginWebViewProps;
    const url = events.source.uri;
    await act(() => {
      events.onError({ nativeEvent: { url, description: '本次连接失败' } });
      events.onMainFrameLoadStart({ nativeEvent: { url } });
      events.onLoadStart?.({ nativeEvent: { url, loading: false } });
      events.onLoadEnd({ nativeEvent: { url } });
    });
    expect(view.getByText(/页面加载失败：本次连接失败/)).toBeTruthy();
    expect(onWebViewState.mock.calls.map(([state]) => state)).toEqual(['error']);
    await act(() => {
      mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
    });
    expect(view.queryByText(/本次连接失败/)).toBeNull();
    expect(onWebViewState.mock.calls.map(([state]) => state)).toEqual(['error', 'start', 'ready']);
  });

  it('keeps shared login controls available with an optional busy footer action', async () => {
    const onClose = jest.fn();
    const onRetry = jest.fn();
    const onContinue = jest.fn();
    const modal = (footer?: React.ReactNode) => (
      <LoginWebViewModal
        actions={<Text onPress={onRetry}>重试登录页</Text>}
        footer={footer}
        error="页面加载失败"
        loading
        loadingText="正在打开登录页"
        title="站点登录"
        subtitle="未登录"
        visible
        onClose={onClose}
      >
        <View>
          <Text>WebView 内容</Text>
        </View>
      </LoginWebViewModal>
    );
    const footer = (loading: boolean) => (
      <LoginWebViewAction icon={ShieldCheck} label="检测并继续" primary loading={loading} onPress={onContinue} />
    );
    const view = await render(modal());

    const nativeModals = view.root?.queryAll((node) => String(node.type) === 'Modal');
    expect(
      nativeModals?.map((node) => ({
        statusBarTranslucent: node.props.statusBarTranslucent,
        navigationBarTranslucent: node.props.navigationBarTranslucent
      }))
    ).toEqual([{ statusBarTranslucent: true, navigationBarTranslucent: true }]);
    expectTexts(view, '正在打开登录页', '页面加载失败');
    await fireEvent.press(view.getByText('重试登录页'));
    await fireEvent.press(view.getByLabelText('关闭'));
    expectCalledOnce({ onRetry, onClose });
    await view.rerender(modal(footer(true)));
    const busyAction = view.getByRole('button', { name: '检测并继续' });
    expect(busyAction.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    await fireEvent.press(busyAction);
    expect(onContinue).not.toHaveBeenCalled();
    expect(view.getByText('WebView 内容')).toBeTruthy();
    await view.rerender(modal(footer(false)));
    await fireEvent.press(view.getByRole('button', { name: '检测并继续' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('shows level requirements without comparison text when all values are unchanged', async () => {
    const view = await render(
      <LinuxDoLevelPanel
        {...levelPanelProps({
          profile: {
            ...officialRiskProfile,
            requirements: officialRiskProfile.requirements.map((item) => ({ ...item, change: 0, displayChange: '' }))
          }
        })}
      />
    );

    expect(view.getByText('被举报帖子')).toBeTruthy();
    expect(view.queryByText(/较上次/)).toBeNull();
  });

  it('guides anonymous users and retains loaded level controls through refresh visibility changes', async () => {
    const onOpenLogin = jest.fn();
    const onRefresh = jest.fn();
    const loggedIn = levelPanelProps({ onOpenLogin, onRefresh });
    const view = await render(
      <LinuxDoLevelPanel {...loggedIn} siteSession={session('linuxdo', 'anonymous')} profile={null} />
    );

    expect(view.getByText('登录后查看等级进度')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('打开 linux.do 登录 / 验证'));
    expect(onOpenLogin).toHaveBeenCalledTimes(1);

    await view.rerender(<LinuxDoLevelPanel {...loggedIn} />);
    expectTexts(view, 'LV 1 → LV 2', '5 / 10');
    const progress = view.getByRole('progressbar', { name: '访问天数，当前 5，要求 10，未通过' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 10, now: 5, text: '5 / 10，未通过' });
    expect(view.getByRole('tab', { name: '等级要求' }).props.accessibilityState.selected).toBe(true);
    expect(view.getByRole('tab', { name: '活跃数据' }).props.accessibilityState.selected).toBe(false);
    expect(view.getByRole('tab', { name: '等级要求' })).toHaveStyle({ minHeight: 48 });
    await fireEvent.press(view.getByText('活跃数据'));
    expect(view.getByRole('tab', { name: '活跃数据' }).props.accessibilityState.selected).toBe(true);
    expect(view.getByText('1小时1分')).toBeTruthy();
    const refresh = view.getByRole('button', { name: '刷新等级' });
    expect(refresh.parent).toHaveStyle({ width: 48, height: 48 });
    await fireEvent.press(refresh);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await view.rerender(<LinuxDoLevelPanel {...loggedIn} busy />);
    const refreshing = view.getByRole('button', { name: '正在刷新等级' });
    expect(refreshing.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    await fireEvent.press(refreshing);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(view.getByText('LV 1 → LV 2')).toBeTruthy();
    expect(view.getByRole('tab', { name: '活跃数据' }).props.accessibilityState.selected).toBe(true);
    for (const active of [false, true]) {
      await view.rerender(<LinuxDoLevelPanel {...loggedIn} active={active} busy />);
      const retainedRefresh = view.getByRole('button', { name: '正在刷新等级' });
      expect(retainedRefresh).toBe(refreshing);
      expect(retainedRefresh.props.accessibilityState.disabled).toBe(true);
      const animating = view.root?.queryAll(
        (instance) => instance.props.accessibilityRole === 'progressbar' && instance.props.accessibilityState?.busy
      );
      expect(animating).toHaveLength(active ? 1 : 0);
      expect(view.getByRole('tab', { name: '活跃数据' }).props.accessibilityState.selected).toBe(true);
      await fireEvent.press(retainedRefresh);
      expect(onRefresh).toHaveBeenCalledTimes(1);
    }
    await view.rerender(<LinuxDoLevelPanel {...loggedIn} error="等级读取失败" />);
    expect(view.getByText('重试等级').parent).toHaveStyle({ borderColor: theme.lineStrong });
    await fireEvent.press(view.getByLabelText('重试等级'));
    expect(onRefresh).toHaveBeenCalledTimes(2);
    expect(view.getByText('LV 1 → LV 2')).toBeTruthy();
  });

  it('shows official risk usage with veto status aligned beside its label and changes below', async () => {
    const view = await render(<LinuxDoLevelPanel {...levelPanelProps({ profile: officialRiskProfile })} />);

    expectTexts(view, 'Connect 当前账号', '通过 3 / 4 项', '2 / 5');
    expect(view.queryByText('40%')).toBeNull();
    expect(view.getAllByTestId('level-risk-used-connect:被举报帖子')).toHaveLength(2);
    expect(view.getAllByTestId('level-risk-remaining-connect:被举报帖子')).toHaveLength(3);
    expect(view.getAllByTestId('level-risk-used-connect:被举报帖子')[0]).toHaveStyle(styles.levelRiskSegmentUsed);
    expect(view.getAllByTestId('level-risk-remaining-connect:被举报帖子')[0]).toHaveStyle(
      styles.levelRiskSegmentRemaining
    );

    const quota = view.getByLabelText('被举报帖子，风险已用 2 / 5，剩余 3，已通过');
    expect(quota.props.accessibilityRole).toBe('progressbar');
    expect(quota.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 2, text: '风险已用 2 / 5' });
    expect(view.getByTestId('level-veto-connect:被禁言').props.accessibilityLabel).toBe('被禁言，当前 0，已通过');
    expect(view.getByTestId('level-veto-connect:被封禁').props.accessibilityLabel).toBe(
      '被封禁，当前 1，未通过，较上次 +2 · 变差'
    );
    expect(view.getByText('较上次 +1 · 变差')).toHaveStyle(styles.levelChangeDanger);
    expect(view.getByText('较上次 -1 · 改善')).toHaveStyle(styles.levelChangeSuccess);
    expect(view.getByTestId('level-veto-connect:被禁言')).toHaveStyle({
      flexDirection: 'column',
      justifyContent: 'center'
    });
    const vetoLabel = view.getByText('被封禁');
    expect(view.getByText('1 · 未通过').parent).toBe(vetoLabel.parent);
    expect(view.getByText('较上次 +2 · 变差').parent).not.toBe(vetoLabel.parent);
  });

  it('labels unverified Connect sessions as Connect 当前会话 instead of Connect 当前账号 (#8)', async () => {
    for (const connectAccountVerified of [false, undefined] as const) {
      const view = await render(
        <LinuxDoLevelPanel {...levelPanelProps({ profile: { ...officialRiskProfile, connectAccountVerified } })} />
      );
      expect(view.getByText('Connect 当前会话')).toBeTruthy();
      expect(view.queryByText('Connect 当前账号')).toBeNull();
    }
  });

  it('announces an achieved minimum requirement with its actual value and bounded progress', async () => {
    const view = await render(
      <LinuxDoLevelPanel
        {...levelPanelProps({
          profile: {
            ...levelProfile,
            requirements: [
              {
                ...levelProfile.requirements[0],
                current: 12,
                displayCurrent: '12',
                met: true,
                ratio: 1
              }
            ],
            achievedCount: 1
          }
        })}
      />
    );

    const progress = view.getByRole('progressbar', { name: '访问天数，当前 12，要求 10，已通过' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 10, now: 10, text: '12 / 10，已通过' });
    expect(view.getByText('较上次 +1')).toBeTruthy();
  });

  it('bounds visual segments for a customized remote risk limit without changing its exact values', async () => {
    const requirement = officialRiskProfile.requirements[0];
    const profile: LinuxDoLevelProfile = {
      ...officialRiskProfile,
      requirements: [
        {
          ...requirement,
          key: 'connect:自定义风险',
          label: '自定义风险',
          current: 25,
          required: 1000,
          ratio: 0.025,
          displayCurrent: '25',
          displayRequired: '1000'
        }
      ],
      achievedCount: 1,
      totalCount: 1
    };
    const view = await render(<LinuxDoLevelPanel {...levelPanelProps({ profile })} />);

    expect(view.getByText('25 / 1000')).toBeTruthy();
    expect(view.getByLabelText('自定义风险，风险已用 25 / 1000，剩余 975，已通过')).toBeTruthy();
    expect(view.getAllByTestId('level-risk-used-connect:自定义风险')).toHaveLength(1);
    expect(view.getAllByTestId('level-risk-remaining-connect:自定义风险')).toHaveLength(19);
  });

  it('validates and routes the NodeImage key without opening a real login page', async () => {
    jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => callback(40, 200, 180, 240));
    const backHandlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, handler) => {
      backHandlers.add(handler);
      return {
        remove: () => {
          backHandlers.delete(handler);
        }
      };
    });
    const onScreenBack = jest.fn(() => true);
    BackHandler.addEventListener('hardwareBackPress', onScreenBack);
    const onAuthorizeNodeImageApiKey = jest.fn();
    const onSaveNodeImageApiKey = jest.fn<(value: string) => Promise<boolean>>().mockResolvedValue(false);
    const onRecoveryThresholdChange = jest.fn();
    const panel = (active = true) => (
      <NodeSeekServicesPanel
        active={active}
        apiKeyBusy={false}
        apiKeyAuthorized={false}
        apiKeySaved={false}
        recoveryThreshold={1}
        theme={theme}
        onAuthorizeApiKey={onAuthorizeNodeImageApiKey}
        onClearApiKey={jest.fn()}
        onRecoveryThresholdChange={onRecoveryThresholdChange}
        onSaveApiKey={onSaveNodeImageApiKey}
      />
    );
    const view = await render(panel());

    expect(view.getByText('读取通道自愈阈值')).toBeTruthy();
    expect(view.queryByLabelText('获取 / 恢复授权', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByLabelText('NodeImage API Key 输入', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByLabelText('3 次')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '读取通道自愈阈值' }));
    await waitFor(() => expect(view.getByLabelText('3 次')).toBeTruthy());
    expect(StyleSheet.flatten(view.getByTestId('menu-view').props.style).top).toBe(440);
    await fireEvent.press(view.getByLabelText('3 次'));
    expect(onRecoveryThresholdChange).toHaveBeenCalledWith(3);
    await waitFor(() => expect(view.queryByLabelText('3 次')).toBeNull());
    await fireEvent.press(view.getByRole('button', { name: '读取通道自愈阈值' }));
    await waitFor(() => expect(view.getByLabelText('关闭次数选择', { includeHiddenElements: true })).toBeTruthy());
    await fireEvent.press(view.getByLabelText('关闭次数选择', { includeHiddenElements: true }));
    expect(onRecoveryThresholdChange).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByRole('button', { name: '读取通道自愈阈值' }));
    await waitFor(() => expect(view.getByLabelText('5 次')).toBeTruthy());
    await act(() => {
      for (const handler of [...backHandlers].reverse()) {
        if (handler({ type: 'hardwareBackPress', timeStamp: 0 })) break;
      }
    });
    expect(onScreenBack).not.toHaveBeenCalled();
    expect(view.queryByLabelText('5 次')).toBeNull();
    expect(onRecoveryThresholdChange).toHaveBeenCalledTimes(1);

    await fireEvent.press(view.getByText('NodeImage 授权'));
    expect(view.queryByLabelText('NodeImage API Key 输入', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('获取 / 恢复授权'));
    expect(onAuthorizeNodeImageApiKey).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByLabelText('手动粘贴备用'));
    expect(view.getByLabelText('保存 Key').props.accessibilityState.disabled).toBe(true);
    expect(view.getByLabelText('NodeImage API Key 输入')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('NodeImage API Key 输入'), 'local-test-key');
    expect(view.getByLabelText('保存 Key').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('保存 Key'));
    expect(onSaveNodeImageApiKey).toHaveBeenCalledWith('local-test-key');
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('local-test-key');
    const success = Promise.withResolvers<boolean>();
    onSaveNodeImageApiKey.mockReturnValueOnce(success.promise);
    await fireEvent.press(view.getByLabelText('保存 Key'));
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('local-test-key');
    await act(async () => success.resolve(true));
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('');
    await fireEvent.press(view.getByLabelText('收起手动备用'));
    expect(view.queryByLabelText('NodeImage API Key 输入')).toBeNull();
    await fireEvent.press(view.getByLabelText('手动粘贴备用'));
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('NodeImage API Key 输入'), 'local-test-key');
    const oldSite = Promise.withResolvers<boolean>();
    onSaveNodeImageApiKey.mockReturnValueOnce(oldSite.promise);
    await fireEvent.press(view.getByLabelText('保存 Key'));
    await view.rerender(panel(false));
    expect(view.queryByLabelText('NodeImage API Key 输入')).toBeNull();
    await view.rerender(panel());
    expect(view.getByRole('button', { name: /^NodeImage 授权/ }).props.accessibilityState.expanded).toBe(false);
    expect(view.queryByLabelText('手动粘贴备用')).toBeNull();
    await fireEvent.press(view.getByText('NodeImage 授权'));
    await fireEvent.press(view.getByLabelText('手动粘贴备用'));
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('NodeImage API Key 输入'), 'local-test-key');
    await act(async () => oldSite.resolve(true));
    expect(view.getByLabelText('NodeImage API Key 输入').props.value).toBe('local-test-key');
  });

  it('settles the App-owned NodeSeek WebView flow and detects only after the user asks', async () => {
    const onCheckLogin = jest.fn();
    const onSetLoadingLoginPage = jest.fn();
    const onShowLoginPanelChange = jest.fn();
    const onWebViewState = jest.fn();
    const props = nodeSeekProps({
      loading: true,
      onCheck: onCheckLogin,
      onSetLoading: onSetLoadingLoginPage,
      onClose: onShowLoginPanelChange,
      onWebViewState
    });
    const view = await render(<NodeSeekLoginHost {...props} />);

    expect(view.getByText('正在打开登录页面…')).toBeTruthy();
    expect(view.queryByTestId('nodeseek-login-webview-settled')).toBeNull();
    expect(view.getByLabelText('刷新页面')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('模拟 WebView 加载完成'));
    await waitFor(() => expect(onWebViewState).toHaveBeenCalledWith('ready', 3));
    expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('检测登录'));
    expect(onCheckLogin).toHaveBeenCalledTimes(1);

    await fireEvent.press(view.getByLabelText('模拟 WebView 加载失败'));
    expect(view.getByText('NodeSeek 页面加载失败：断网')).toBeTruthy();
    expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();
    expect(onWebViewState).toHaveBeenCalledWith('error', 3);
    expect(onSetLoadingLoginPage).toHaveBeenCalledWith(false);

    await fireEvent.press(view.getByLabelText('刷新页面'));
    expect(onSetLoadingLoginPage).toHaveBeenLastCalledWith(true);
    expect(view.queryByTestId('nodeseek-login-webview-settled')).toBeNull();
    expect(mockReload).toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('关闭'));
    expect(onShowLoginPanelChange).toHaveBeenCalledTimes(1);

    await view.rerender(nodeSeekLogin({ webViewBlockMessage: '当前环境禁止打开登录页' }));
    expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();
  });

  it.each(['manual', 'recovery'] as const)(
    'keeps the current Linux.do document alive while %s login initialization finishes',
    async (entry) => {
      const props = linuxDoVerifyProps({
        loadingLinuxDoPage: false,
        recoveryPanel:
          entry === 'recovery'
            ? { phase: 'web', dedicated: false, results: [{ kind: 'reading', outcome: 'pending' }] }
            : undefined
      });
      const view = await render(<LinuxDoVerifyModal {...props} />);
      const webView = view.getByTestId('mock-login-webview');
      const mounts = mockLoginWebViewMounts.length;

      await view.rerender(<LinuxDoVerifyModal {...props} checking />);

      expect(view.getByTestId('mock-login-webview')).toBe(webView);
      expect(mockLoginWebViewMounts).toHaveLength(mounts);
      expect(view.queryByText(entry === 'recovery' ? '正在确认访问是否恢复' : '正在确认登录状态')).toBeNull();
      const disabledActions = ['正在检测…', '刷新页面', ...(entry === 'manual' ? ['清除登录'] : [])];
      for (const label of disabledActions) {
        const action = view.getByLabelText(label);
        expect(action.props.accessibilityState.disabled).toBe(true);
        await fireEvent.press(action);
      }
      expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
      expect(props.onResetLinuxDoWebView).not.toHaveBeenCalled();
      expect(props.onClearLinuxDoCookie).not.toHaveBeenCalled();
      expect(view.getByLabelText('关闭').props.accessibilityState.disabled).toBe(false);

      await view.rerender(<LinuxDoVerifyModal {...props} />);
      expect(view.getByTestId('mock-login-webview')).toBe(webView);
      expect(mockLoginWebViewMounts).toHaveLength(mounts);
      expect(view.getByLabelText('刷新页面').props.accessibilityState.disabled).toBe(false);

      await view.rerender(<LinuxDoVerifyModal {...props} checking mountLinuxDoWebView={false} />);
      expect(view.queryByTestId('mock-login-webview')).toBeNull();
      expect(view.getByText(entry === 'recovery' ? '正在确认访问是否恢复' : '正在确认登录状态')).toBeTruthy();
    }
  );

  it.each(['pending', 'known', 'hidden'] as const)(
    'chooses the effective DoH route on the first allowed verification mount (%s)',
    async (mode) => {
      const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery('idle') });
      const view = await render(
        <LinuxDoVerifyModal
          {...props}
          showLinuxDoPanel={mode !== 'hidden'}
          encryptedDns={mode === 'known'}
          webViewBlockMessage="代理状态读取中。"
        />
      );
      expect(view.queryByTestId('mock-login-webview')).toBeNull();
      await view.rerender(<LinuxDoVerifyModal {...props} encryptedDns webViewBlockMessage="" linuxDoWebViewKey={2} />);
      expect(mockLoginWebViewMounts).toEqual(['https://linux.do/latest']);
      expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
      expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(true);
    }
  );

  it.each(['idle', 'web'] as const)(
    'checks the forum first with DoH and keeps the alternate verification available (%s)',
    async (phase) => {
      const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery(phase) });
      const view = await render(<LinuxDoVerifyModal {...props} encryptedDns />);
      expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
      expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(true);
      await fireEvent.press(view.getByLabelText('刷新页面'));
      await view.rerender(<LinuxDoVerifyModal {...props} encryptedDns linuxDoWebViewKey={2} />);
      expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
      await fireEvent.press(view.getByLabelText('备用验证'));
      await view.rerender(<LinuxDoVerifyModal {...props} encryptedDns linuxDoWebViewKey={3} />);
      expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
      expect(view.queryByLabelText('备用验证')).toBeNull();
    }
  );

  it('starts the DoH forum probe on manual check before load end', async () => {
    const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery('web') });
    const view = await render(<LinuxDoVerifyModal {...props} encryptedDns />);
    const navigation = { nativeEvent: { url: 'https://linux.do/latest', loading: true, progress: 0.81 } };
    await act(() => {
      mockLoginWebViewProps.onLoadStart(navigation);
      mockLoginWebViewProps.onLoadProgress(navigation);
    });
    mockInjectJavaScript.mockClear();
    await fireEvent.press(view.getByLabelText('检测并继续'));
    expectCalledOnce({ check: props.onCheckLinuxDoCookie, mockInjectJavaScript });
  });

  it('leaves account login and OAuth traffic with WebView', async () => {
    const props = linuxDoVerifyProps();
    const view = await render(<LinuxDoVerifyModal {...props} />);
    expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(false);
    await view.rerender(<LinuxDoVerifyModal {...props} githubAuthMode linuxDoWebViewKey={2} />);
    expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(false);
  });

  it('opens the working challenge directly and returns only after its document probe', async () => {
    const props = linuxDoVerifyProps({ onForumDocument: jest.fn(), recoveryPanel: dedicatedRecovery() });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
    expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(true);
    expect(view.getByLabelText('检测并继续')).toBeTruthy();
    expect(view.queryByLabelText('清除登录')).toBeNull();
    const previousMessage = mockLoginWebViewProps.onMessage;
    await view.rerender(<LinuxDoVerifyModal {...props} linuxDoWebViewKey={2} />);
    const ready = linuxDoWebViewMessage('https://cdk.linux.do', {
      documentKey: 'https://cdk.linux.do/login:1000',
      hasChallengeMarker: false
    });
    await act(() => previousMessage(ready));
    expect(props.onForumDocument).not.toHaveBeenCalled();
    await act(() => {
      mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://cdk.linux.do/' } });
      mockLoginWebViewProps.onHttpError({ nativeEvent: { url: 'https://cdk.linux.do/', statusCode: 403 } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://cdk.linux.do/' } });
    });
    expect(view.getByTestId('mock-login-webview')).toBeTruthy();
    expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
    await act(() => {
      mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://cdk.linux.do/login' } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://cdk.linux.do/login' } });
    });
    expect(props.onForumDocument).not.toHaveBeenCalled();
    await act(() => mockLoginWebViewProps.onMessage(ready));
    expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
    expect(mockLoginWebViewProps.androidUseAppRequestHandler).toBe(true);
    expect(props.onForumDocument).toHaveBeenCalledTimes(1);
    expect(props.onForumDocument).toHaveBeenCalledWith(2, 'challenge-return');
    await act(() => mockLoginWebViewProps.onMessage(ready));
    expect(props.onForumDocument).toHaveBeenCalledTimes(1);
    expect(props.onHandleLinuxDoMessage).not.toHaveBeenCalled();
    expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
    expect(props.onClearLinuxDoCookie).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('检测并继续'));
    expect(props.onCheckLinuxDoCookie).toHaveBeenCalledTimes(1);
    await view.rerender(<LinuxDoVerifyModal {...props} showLinuxDoPanel={false} />);
    await view.rerender(<LinuxDoVerifyModal {...props} linuxDoWebViewKey={3} />);
    expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
  });

  it.each(['start', 'finish'] as const)(
    'shows a Linux.do HTTP failure when the next document first reports its %s',
    async (firstEvent) => {
      const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery() });
      await render(<LinuxDoVerifyModal {...props} />);
      const firstUrl = 'https://cdk.linux.do/';
      const nextUrl = 'https://cdk.linux.do/login';
      const errorText = '页面返回 HTTP 502，可以重新打开后再试。';
      await act(() => {
        mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: firstUrl } });
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: firstUrl } });
        mockLoginWebViewProps.onHttpError({ nativeEvent: { url: nextUrl, statusCode: 502 } });
      });
      expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalledWith(errorText, 1, 5);

      await act(() => {
        if (firstEvent === 'start') mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: nextUrl } });
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: nextUrl } });
      });
      expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith(errorText, 1, 5);

      await act(() => {
        if (firstEvent === 'finish') mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: nextUrl } });
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: nextUrl } });
      });
      expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith(errorText, 1, 5);

      await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: nextUrl, loading: true } }));
      expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith('', 1, 5);
    }
  );

  it.each(['before-frame', 'before-history', 'after-history'] as const)(
    'keeps the HTTP error for a same-URL CDK navigation (%s) and accepts a successful retry',
    async (order) => {
      const props = linuxDoVerifyProps({ onForumDocument: jest.fn(), recoveryPanel: dedicatedRecovery() });
      await render(<LinuxDoVerifyModal {...props} />);
      const url = 'https://cdk.linux.do/login';
      const start = { nativeEvent: { url, loading: true } };
      const end = { nativeEvent: { url, loading: false } };
      const fail = () => mockLoginWebViewProps.onHttpError({ nativeEvent: { url, statusCode: 502 } });
      const ready = (clock: number) =>
        linuxDoWebViewMessage('https://cdk.linux.do', { documentKey: url + ':' + clock, hasChallengeMarker: false });
      await act(() => {
        mockLoginWebViewProps.onLoadStart(start);
        mockLoginWebViewProps.onLoadEnd(end);
      });
      await act(() => {
        if (order === 'before-frame') fail();
        mockLoginWebViewProps.onMainFrameLoadStart(start);
        if (order === 'before-history') fail();
        mockLoginWebViewProps.onLoadStart(start);
        if (order === 'after-history') fail();
        mockLoginWebViewProps.onLoadEnd(end);
        mockLoginWebViewProps.onMessage(ready(2000));
      });
      expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith(expect.stringContaining('502'), 1, 5);
      expect(props.onForumDocument).not.toHaveBeenCalled();
      expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
      await act(() => {
        mockLoginWebViewProps.onMainFrameLoadStart(start);
        // A cached retry may have reached 100% by the visited-history callback.
        mockLoginWebViewProps.onLoadStart(order === 'after-history' ? end : start);
        mockLoginWebViewProps.onLoadEnd(end);
        mockLoginWebViewProps.onMessage(ready(3000));
      });
      expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith('', 1, 5);
      expect(props.onForumDocument).toHaveBeenCalledWith(1, 'challenge-return');
      expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
    }
  );

  it('ignores HTTP failures from the previous verification WebView during and after a network change', async () => {
    const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery() });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    const old = mockLoginWebViewProps;
    const failure = { nativeEvent: { url: 'https://cdk.linux.do/', statusCode: 502 } };
    for (const change of [{ webViewBlockMessage: '网络切换中' }, {}, { linuxDoWebViewKey: 2 }]) {
      await view.rerender(<LinuxDoVerifyModal {...props} {...change} />);
      await act(() => old.onHttpError(failure));
    }
    const last = mockLoginWebViewProps;
    await view.unmount();
    await act(() => last.onHttpError(failure));
    expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();
  });

  it('discards an unfinished HTTP failure when a network block replaces the WebView at the same URL', async () => {
    const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery() });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    const url = 'https://cdk.linux.do/';
    const start = { nativeEvent: { url, loading: true } };
    await act(() => {
      mockLoginWebViewProps.onLoadStart(start);
      mockLoginWebViewProps.onHttpError({ nativeEvent: { url, statusCode: 502 } });
    });
    expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith(expect.stringContaining('502'), 1, 5);
    await view.rerender(<LinuxDoVerifyModal {...props} webViewBlockMessage="网络切换中" />);
    await view.rerender(<LinuxDoVerifyModal {...props} />);
    await act(() => {
      mockLoginWebViewProps.onMainFrameLoadStart(start);
      mockLoginWebViewProps.onLoadStart(start);
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
    });
    expect(props.onSetLinuxDoWebViewError).toHaveBeenLastCalledWith('', 1, 5);
  });

  it('reopens the real verification page when the connection closes before the document loads', async () => {
    const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery() });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    const url = 'https://cdk.linux.do/';
    await act(() => {
      mockLoginWebViewProps.onLoadStart({ nativeEvent: { url } });
      mockLoginWebViewProps.onError({ nativeEvent: { url, description: 'net::ERR_CONNECTION_CLOSED' } });
    });
    expect(props.onSetLinuxDoWebViewError).toHaveBeenCalledWith(expect.stringContaining('连接已关闭'), 1, 5);
    expect(view.queryByLabelText('检测并继续')).toBeNull();
    await fireEvent.press(view.getByLabelText('重新打开验证'));
    expect(props.onResetLinuxDoWebView).toHaveBeenCalledTimes(1);
    expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
    await view.rerender(<LinuxDoVerifyModal {...props} linuxDoWebViewKey={2} />);
    expect(mockLoginWebViewProps.source.uri).toBe(url);
  });

  it('observes a direct main-site document without arming an automatic challenge return', async () => {
    const onForumDocument = jest.fn();
    const props = linuxDoVerifyProps({
      handleLinuxDoNavigation: jest.fn(() => true),
      onForumDocument,
      recoveryPanel: dedicatedRecovery('idle')
    });
    await render(<LinuxDoVerifyModal {...props} />);
    const url = 'https://linux.do/latest';
    const page = linuxDoWebViewMessage(url, {});
    mockLoginWebViewProps.onShouldStartLoadWithRequest({ url, isTopFrame: false });
    expect(props.onForumDocument).not.toHaveBeenCalled();
    await act(() => mockLoginWebViewProps.onMessage(page));
    expect(props.onHandleLinuxDoMessage).not.toHaveBeenCalled();
    mockLoginWebViewProps.onShouldStartLoadWithRequest({ url, isTopFrame: true });
    expect(props.onForumDocument).toHaveBeenCalledWith(1, 'navigation');
    onForumDocument.mockClear();
    await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url } }));
    expect(props.onForumDocument).toHaveBeenCalledWith(1, 'navigation');
    await act(() => mockLoginWebViewProps.onMessage(page));
    expect(jest.mocked(props.onHandleLinuxDoMessage).mock.lastCall).toEqual([page, 1]);
    expect(props.onForumDocument).not.toHaveBeenCalledWith(1, 'challenge-return');
  });

  it.each(['network', 'early-http'] as const)(
    'does not return from a failed challenge login document: %s',
    async (failure) => {
      const props = linuxDoVerifyProps({ onForumDocument: jest.fn(), recoveryPanel: dedicatedRecovery() });
      await render(<LinuxDoVerifyModal {...props} />);
      const url = 'https://cdk.linux.do/login';
      await act(() => {
        if (failure === 'early-http') mockLoginWebViewProps.onHttpError({ nativeEvent: { url, statusCode: 500 } });
        mockLoginWebViewProps.onLoadStart({ nativeEvent: { url } });
        // Android emits finish before its network error, without a code on that first event.
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
        if (failure === 'network') mockLoginWebViewProps.onError({ nativeEvent: { url, description: '断网' } });
        mockLoginWebViewProps.onMessage(
          linuxDoWebViewMessage(url, { documentKey: url + ':1000', hasChallengeMarker: false })
        );
      });
      expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
      expect(props.onForumDocument).not.toHaveBeenCalled();
    }
  );

  it('keeps ordinary account login separate and retries a blocked result only on request', async () => {
    const props = linuxDoVerifyProps({ onRetryRecovery: jest.fn() });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
    expect(view.getByLabelText('检测登录')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('网站验证'));
    expect(props.onResetLinuxDoWebView).toHaveBeenCalledTimes(1);
    await view.rerender(<LinuxDoVerifyModal {...props} linuxDoWebViewKey={2} />);
    expect(mockLoginWebViewProps.source.uri).toBe('https://cdk.linux.do/');
    const blocked = {
      ...props,
      recoveryPanel: {
        phase: 'result' as const,
        dedicated: false,
        results: [{ kind: 'reading' as const, outcome: 'verification-required' as const }]
      }
    };
    await view.rerender(<LinuxDoVerifyModal {...blocked} />);
    expect(props.onRetryRecovery).not.toHaveBeenCalled();
    expect(view.getByText('还需要一次验证')).toBeTruthy();
    expect(view.queryByLabelText('检测并继续')).toBeNull();
    await fireEvent.press(view.getByLabelText('重新验证'));
    expect(props.onRetryRecovery).toHaveBeenCalledTimes(1);
    await view.rerender(<LinuxDoVerifyModal {...blocked} showLinuxDoPanel={false} />);
    await view.rerender(<LinuxDoVerifyModal {...blocked} />);
    expect(props.onRetryRecovery).toHaveBeenCalledTimes(1);
    await view.rerender(<LinuxDoVerifyModal {...props} loginFormMode />);
    expect(view.queryByLabelText('网站验证')).toBeNull();
    await view.rerender(
      <LinuxDoVerifyModal
        {...props}
        recoveryPanel={{
          phase: 'result',
          dedicated: true,
          results: [
            { kind: 'page', outcome: 'completed' },
            { kind: 'reading', outcome: 'stale' }
          ]
        }}
      />
    );
    expect(view.getByText('检测结果')).toBeTruthy();
    expect(view.queryByText('验证已完成')).toBeNull();
    expectTexts(view, '已恢复', '请求已过期，请返回原页面重试。');
  });

  it.each(['pending', 'completed', 'failed', 'stale'] as const)(
    'does not open another verification for a %s recovery result',
    async (outcome) => {
      const props = linuxDoVerifyProps({
        onRetryRecovery: jest.fn(),
        recoveryPanel: dedicatedRecovery('result', outcome)
      });
      const view = await render(<LinuxDoVerifyModal {...props} />);
      expectNoCalls({ onRetryRecovery: props.onRetryRecovery, onCheckLinuxDoCookie: props.onCheckLinuxDoCookie });
      expect(view.getByLabelText(outcome === 'pending' ? '重新验证' : '返回原页面')).toBeTruthy();
      expect(
        view.getByText(outcome === 'pending' ? '等待继续检测' : outcome === 'completed' ? '验证已完成' : '检测结果')
      ).toBeTruthy();
    }
  );

  it('records a main-document HTTP error even when navigation guards ignore its display update', async () => {
    const props = linuxDoVerifyProps();
    await render(<LinuxDoVerifyModal {...props} />);
    await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest' } }));
    jest.mocked(props.onSetLinuxDoWebViewError).mockClear();
    await documentError('https://linux.do/challenge', 404);
    expect(props.onVerificationPageEvent).toHaveBeenCalledWith(
      {
        verificationAction: 'http-error',
        verificationPage: 'challenge',
        status: 404,
        hasLoadError: true,
        isDocumentUrlMatch: false
      },
      1
    );
    expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();
  });

  it('ends the current saved-login attempt on a failed LinuxDo document while leaving an interactive challenge open', async () => {
    const props = linuxDoVerifyProps({ loginFormMode: true, credentialAttempt: 9 });
    await render(<LinuxDoVerifyModal {...props} />);
    const url = 'https://linux.do/login';
    await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url } }));
    jest.mocked(props.onSetLinuxDoWebViewError).mockClear();
    await documentError(url, 403);
    expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();
    await documentError(url, 503);
    expect(props.onSetLinuxDoWebViewError).toHaveBeenCalledWith(expect.stringContaining('503'), 1, 9);
  });

  it('preserves HTTP 429 and 503 error prompts and manual check entry during returning while keeping 403 usable', async () => {
    const props = linuxDoVerifyProps({
      onForumDocument: jest.fn(),
      recoveryPanel: dedicatedRecovery('web', 'pending', 'page')
    });
    const view = await render(<LinuxDoVerifyModal {...props} />);
    await act(() => {
      mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://cdk.linux.do/login' } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://cdk.linux.do/login' } });
      mockLoginWebViewProps.onMessage(
        linuxDoWebViewMessage('https://cdk.linux.do', {
          documentKey: 'https://cdk.linux.do/login:1000',
          hasChallengeMarker: false
        })
      );
    });
    expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
    jest.mocked(props.onSetLinuxDoWebViewError).mockClear();

    // Early 429 before onLoadStart does not match documentUrl yet (still https://cdk.linux.do/login).
    await documentError('https://linux.do/latest', 429);
    expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();

    // Matching main-document 403 keeps the interactive challenge usable without an error banner.
    await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest' } }));
    jest.mocked(props.onSetLinuxDoWebViewError).mockClear();
    await documentError('https://linux.do/latest', 403);
    expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();

    // Matching main-document 429 and 503 during returning keep both error prompt and manual check entry.
    await documentError('https://linux.do/latest', 429);
    expect(props.onSetLinuxDoWebViewError).toHaveBeenCalledWith(expect.stringContaining('429'), 1, 5, 429);
    expect(view.getByLabelText('检测并继续')).toBeTruthy();

    jest.mocked(props.onSetLinuxDoWebViewError).mockClear();
    await documentError('https://linux.do/latest', 503);
    expect(props.onSetLinuxDoWebViewError).toHaveBeenCalledWith(expect.stringContaining('503'), 1, 5);
    expect(view.getByLabelText('检测并继续')).toBeTruthy();
  });

  it('separates permitted document navigation from display-only history callbacks', async () => {
    const onDocumentNavigation = jest.fn();
    const props = linuxDoVerifyProps({ handleLinuxDoNavigation: jest.fn(() => true) });
    const view = await render(<LinuxDoVerifyModal {...props} onDocumentNavigation={onDocumentNavigation} />);
    const navigation = mockLoginWebViewProps.onShouldStartLoadWithRequest;
    await act(() =>
      mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest', loading: true } })
    );
    expect(onDocumentNavigation).not.toHaveBeenCalled();
    expect(navigation({ url: 'https://linux.do/latest', isTopFrame: false })).toBe(true);
    expect(onDocumentNavigation).not.toHaveBeenCalled();
    expect(navigation({ url: 'https://linux.do/latest' })).toBe(true);
    expect(onDocumentNavigation).toHaveBeenCalledWith(1, 'https://linux.do/latest');
    expect(navigation({ url: 'https://linux.do/latest?__cf_chl_tk=abc' })).toBe(true);
    expect(onDocumentNavigation).toHaveBeenLastCalledWith(1, 'https://linux.do/latest?__cf_chl_tk=abc');
    jest.mocked(props.handleLinuxDoNavigation).mockReturnValueOnce(false);
    expect(navigation({ url: 'https://example.com/' })).toBe(false);
    await view.rerender(
      <LinuxDoVerifyModal {...props} onDocumentNavigation={onDocumentNavigation} linuxDoWebViewKey={2} />
    );
    navigation({ url: 'https://linux.do/latest' });
    expect(onDocumentNavigation).toHaveBeenCalledTimes(2);
  });

  it('lets Android choose the NodeSeek verification WebView user agent', async () => {
    await render(nodeSeekLogin({ visible: true }));

    expect(mockLoginWebViewProps.userAgent).toBeUndefined();
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'keeps the current %s login page when load completion arrives just before its deadline',
    async (site) => {
      let view: Awaited<ReturnType<typeof render>> | undefined;
      const urlBySite = {
        linuxdo: 'https://linux.do/latest',
        nodeseek: 'https://www.nodeseek.com/'
      };
      function Harness() {
        const [loading, setLoading] = React.useState(true);
        const [error, setError] = React.useState('');
        if (site === 'linuxdo') {
          return (
            <LinuxDoVerifyModal
              {...linuxDoVerifyProps({
                loadingLinuxDoPage: loading,
                onSetLoadingLinuxDoPage: setLoading,
                linuxDoWebViewError: error,
                onSetLinuxDoWebViewError: setError
              })}
            />
          );
        }
        return <NodeSeekLoginHost {...nodeSeekProps({ loading, onSetLoading: setLoading })} />;
      }
      jest.useFakeTimers();
      try {
        view = await render(<Harness />);
        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
        await act(async () => {
          jest.advanceTimersByTime(11_999);
          mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: urlBySite[site], loading: false } });
          jest.advanceTimersByTime(1);
        });
        expect(view.queryByText(/页面打开超时/)).toBeNull();
        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      } finally {
        if (view) await view.unmount();
        jest.useRealTimers();
      }
    }
  );

  it.each([true, false])('uses the forum deadline after CDK returns to the same WebView (DoH=%s)', async (doh) => {
    jest.useFakeTimers();
    const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery('idle'), encryptedDns: doh });
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(<LinuxDoVerifyModal {...props} />);
      if (doh) {
        await fireEvent.press(view.getByLabelText('备用验证'));
        await view.rerender(<LinuxDoVerifyModal {...props} linuxDoWebViewKey={2} />);
      }
      const original = view.getByTestId('mock-login-webview');
      const url = 'https://cdk.linux.do/login';
      if (doh) {
        await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://cdk.linux.do/' } }));
        await act(async () => jest.advanceTimersByTime(13_000));
        expect(view.queryByTestId('mock-login-webview')).toBe(original);
        expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
      }
      await act(() => {
        mockLoginWebViewProps.onLoadStart({ nativeEvent: { url } });
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
        mockLoginWebViewProps.onMessage(
          linuxDoWebViewMessage('https://cdk.linux.do', { documentKey: url + ':1000', hasChallengeMarker: false })
        );
      });
      expect(mockLoginWebViewProps.source.uri).toBe('https://linux.do/latest');
      await act(() => mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest' } }));
      await act(async () => jest.advanceTimersByTime(12_000));
      if (!doh) {
        expect(view.queryByTestId('mock-login-webview')).toBeNull();
        expect(view.getByLabelText('重新打开验证')).toBeTruthy();
        return;
      }
      expect(view.getByTestId('mock-login-webview')).toBe(original);
      expect(view.queryByText(/主站加载较慢/)).toBeNull();
      await act(async () => jest.advanceTimersByTime(18_000));
      expect(view.getByText(/主站加载较慢/)).toBeTruthy();
      expect(view.getByTestId('mock-login-webview')).toBe(original);
      expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
      await act(() => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://linux.do/latest' } }));
      expect(view.queryByText(/主站加载较慢/)).toBeNull();
      await fireEvent.press(view.getByLabelText('检测并继续'));
      expect(props.onCheckLinuxDoCookie).toHaveBeenCalledTimes(1);
    } finally {
      await view?.unmount();
      jest.useRealTimers();
    }
  });

  it.each(['finished', 'stalled', 'slow', 'failed'] as const)(
    'keeps a %s DoH forum document mounted when progress callbacks stop',
    async (outcome) => {
      jest.useFakeTimers();
      const props = linuxDoVerifyProps({ recoveryPanel: dedicatedRecovery('idle') });
      let view: Awaited<ReturnType<typeof render>> | undefined;
      try {
        view = await render(<LinuxDoVerifyModal {...props} encryptedDns />);
        const original = view.getByTestId('mock-login-webview');
        const advance = (ms: number, progress?: number) =>
          act(async () => {
            jest.advanceTimersByTime(ms);
            if (progress !== undefined) mockLoginWebViewProps.onLoadProgress({ nativeEvent: { progress } });
          });
        await advance(1_000, outcome === 'stalled' ? undefined : 0.1);
        await advance(15_000);
        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
        if (outcome === 'finished') {
          await advance(2_000, 0.9);
          await advance(20_000);
          expect(view.getByTestId('mock-login-webview')).toBe(original);
          expect(view.queryByText(/主站加载较慢/)).toBeNull();
        } else {
          await advance(13_999, outcome === 'slow' ? 0.6 : undefined);
          expect(view.queryByText(/主站加载较慢/)).toBeNull();
          await advance(1);
          expect(view.getByTestId('mock-login-webview')).toBe(original);
          expect(view.getByText(/主站加载较慢/)).toBeTruthy();
          expectNoCalls({ error: props.onSetLinuxDoWebViewError, check: props.onCheckLinuxDoCookie });
          if (outcome === 'slow') {
            await advance(8_000, 0.95);
            expect(view.queryByText(/主站加载较慢/)).toBeNull();
            expect(view.getByTestId('mock-login-webview')).toBe(original);
            await fireEvent.press(view.getByLabelText('检测并继续'));
            expect(props.onCheckLinuxDoCookie).toHaveBeenCalledTimes(1);
          } else if (outcome === 'failed') {
            await act(() =>
              mockLoginWebViewProps.onError({
                nativeEvent: { url: 'https://linux.do/latest', description: 'net::ERR_CONNECTION_RESET' }
              })
            );
            expect(view.queryByText(/主站加载较慢/)).toBeNull();
            expect(view.queryByTestId('mock-login-webview')).toBeNull();
            expect(view.getByLabelText('重新打开验证')).toBeTruthy();
            expect(props.onCheckLinuxDoCookie).not.toHaveBeenCalled();
          } else {
            await fireEvent.press(view.getByLabelText('刷新页面'));
            expect(props.onResetLinuxDoWebView).toHaveBeenCalledTimes(1);
            await view.rerender(<LinuxDoVerifyModal {...props} encryptedDns linuxDoWebViewKey={2} />);
            expect(view.queryByText(/主站加载较慢/)).toBeNull();
          }
        }
      } finally {
        await view?.unmount();
        jest.useRealTimers();
      }
    }
  );

  it('unmounts a timed-out NodeSeek WebView until the user refreshes', async () => {
    jest.useFakeTimers();
    try {
      const view = await render(nodeSeekLogin({ loading: true }));

      expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(12_000));

      expect(view.getByText('NodeSeek 页面打开超时：请检查网络后重新打开。')).toBeTruthy();
      expect(view.queryByTestId('mock-login-webview')).toBeNull();
      expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();

      await fireEvent.press(view.getByLabelText('刷新页面'));
      expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      expect(mockLoginWebViewMounts).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits for the requested login document before probing a saved credential', async () => {
    const props = nodeSeekProps({ loading: false });
    const view = await render(<NodeSeekLoginHost {...props} />);
    await act(async () => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://www.nodeseek.com/' } }));
    mockInjectJavaScript.mockClear();
    await view.rerender(<NodeSeekLoginHost {...props} loginFormMode credentialAttempt={1} />);
    expect(mockInjectJavaScript).not.toHaveBeenCalled();
    await act(async () => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: 'https://www.nodeseek.com/' } }));
    expect(mockInjectJavaScript).not.toHaveBeenCalled();
    const url = mockLoginWebViewProps.source.uri;
    await act(async () => mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url, loading: true } }));
    await act(async () => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } }));
    expect(mockInjectJavaScript).toHaveBeenCalledTimes(1);
  });

  it('keeps login WebViews mounted while a new credential fill attempt is injected', async () => {
    const nodeSeek = await render(nodeSeekLogin({ credentialAttempt: 1, loginFormMode: true }));
    expect(mockLoginWebViewMounts).toHaveLength(1);
    await act(async () => mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url: mockLoginWebViewProps.source.uri } }));
    mockInjectJavaScript.mockClear();

    await nodeSeek.rerender(nodeSeekLogin({ credentialAttempt: 2, loginFormMode: true }));
    expect(mockLoginWebViewMounts).toHaveLength(1);
    expect(mockInjectJavaScript).toHaveBeenCalledWith(expect.stringContaining('const attempt = 2;'));
    await nodeSeek.unmount();
  });

  it('starts the verification page timeout only after its WebView can mount', async () => {
    jest.useFakeTimers();
    try {
      const props = linuxDoVerifyProps({ mountLinuxDoWebView: false });
      const view = await render(<LinuxDoVerifyModal {...props} />);
      await act(async () => jest.advanceTimersByTime(12_000));
      expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();
      await view.rerender(<LinuxDoVerifyModal {...props} mountLinuxDoWebView />);
      await act(async () => jest.advanceTimersByTime(12_000));
      expect(props.onSetLinuxDoWebViewError).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets Android choose the linux.do verification WebView user agent', async () => {
    await render(<LinuxDoVerifyModal {...linuxDoVerifyProps()} />);

    expect(mockLoginWebViewProps.userAgent).toBeUndefined();
  });

  it.each([
    ['timeout', false],
    ['timeout', true],
    ['renderer-gone', true]
  ] satisfies ['timeout' | 'renderer-gone', boolean][])(
    'keeps the linux.do WebView unmounted after %s until explicit refresh, recovery: %s',
    async (failure, dedicated) => {
      jest.useFakeTimers();
      try {
        const onResetLinuxDoWebView = jest.fn();
        const recoveryPanel = dedicated ? dedicatedRecovery('web', 'pending', 'page') : undefined;
        const props = linuxDoVerifyProps({ onResetLinuxDoWebView, recoveryPanel });
        const view = await render(<LinuxDoVerifyModal {...props} />);
        const expiredWebView = mockLoginWebViewProps;

        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
        await act(async () => {
          if (failure === 'timeout') jest.advanceTimersByTime(12_000);
          else expiredWebView.onRenderProcessGone();
        });

        expect(view.queryByTestId('mock-login-webview')).toBeNull();
        jest.mocked(props.onSetLinuxDoWebViewError).mockClear();
        await act(() => {
          expiredWebView.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest', loading: true } });
          expiredWebView.onLoadEnd({ nativeEvent: { url: 'https://linux.do/latest' } });
        });
        expect(view.queryByTestId('mock-login-webview')).toBeNull();
        expect(props.onSetLinuxDoWebViewError).not.toHaveBeenCalled();
        expect(expiredWebView.onShouldStartLoadWithRequest({ url: 'https://linux.do/latest' })).toBe(false);
        await fireEvent.press(view.getByLabelText('刷新页面'));
        expect(onResetLinuxDoWebView).toHaveBeenCalledTimes(1);
        await view.rerender(
          <LinuxDoVerifyModal
            {...linuxDoVerifyProps({
              linuxDoWebViewKey: 2,
              recoveryPanel,
              onResetLinuxDoWebView
            })}
          />
        );
        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each([true, false, undefined])(
    'preserves the linux.do loading state reported by a loading-start event with loading=%s',
    async (loading) => {
      const onSetLoadingLinuxDoPage = jest.fn();
      const view = await render(<LinuxDoVerifyModal {...linuxDoVerifyProps({ onSetLoadingLinuxDoPage })} />);

      await fireEvent.press(view.getByLabelText('模拟 WebView 加载完成'));
      onSetLoadingLinuxDoPage.mockClear();
      await act(() => {
        mockLoginWebViewProps.onLoadStart({ nativeEvent: { url: 'https://linux.do/latest', loading } });
      });

      expect(onSetLoadingLinuxDoPage).toHaveBeenCalledTimes(1);
      expect(onSetLoadingLinuxDoPage).toHaveBeenCalledWith(loading !== false, 1);
    }
  );

  it('keeps ordinary NodeSeek browsing open after a trusted logged-in hint until manual detection', async () => {
    const onCheck = jest.fn();
    const onClose = jest.fn();
    const props = nodeSeekProps({ onCheck, onClose });
    const view = await render(<NodeSeekLoginHost {...props} />);
    const url = 'https://www.nodeseek.com/';
    await act(() => {
      mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url, loading: true } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
      mockLoginWebViewProps.onMessage(nodeSeekLoginHint(url, { bridgeUrl: new URL(url).origin }));
    });
    expectNoCalls({ onCheck, onClose });
    expect(view.getByTestId('mock-login-webview')).toBeTruthy();
    expect(view.getByTestId('mock-login-webview').parent?.props.pointerEvents).toBe('auto');
    await fireEvent.press(view.getByLabelText('检测登录'));
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'checks a pending NodeSeek recovery once after a trusted account hint, origin-only bridge: %s',
    async (originOnly) => {
      const onCheck = jest.fn();
      const props = nodeSeekProps({ onCheck, recoveryPending: true });
      const view = await render(<NodeSeekLoginHost {...props} />);
      const url = 'https://www.nodeseek.com/';
      const message = nodeSeekLoginHint(url, { bridgeUrl: originOnly ? new URL(url).origin : url });
      await act(() => {
        mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url, loading: true } });
        mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
      });
      expect(onCheck).not.toHaveBeenCalled();
      await act(() => mockLoginWebViewProps.onMessage(message));
      expect(onCheck).toHaveBeenCalledTimes(1);
      expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      await act(() => mockLoginWebViewProps.onMessage(message));
      await fireEvent.press(view.getByLabelText('刷新页面'));
      await act(() => mockLoginWebViewProps.onMessage(message));
      expect(onCheck).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['timeout', 'renderer-gone'] as const)(
    'keeps a %s document unmounted when a late start arrives',
    async (failure) => {
      jest.useFakeTimers();
      try {
        const view = await render(nodeSeekLogin({ loading: true }));
        const old = mockLoginWebViewProps;
        await act(() => {
          if (failure === 'timeout') jest.advanceTimersByTime(12_000);
          else old.onRenderProcessGone();
        });
        expect(view.queryByTestId('mock-login-webview')).toBeNull();
        await act(() => old.onMainFrameLoadStart({ nativeEvent: { url: 'https://www.nodeseek.com/', loading: true } }));
        expect(view.queryByTestId('mock-login-webview')).toBeNull();
        await fireEvent.press(view.getByLabelText('重新打开登录页'));
        expect(view.getByTestId('mock-login-webview')).toBeTruthy();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('rejects unsafe NodeSeek recovery hints and gives manual detection priority', async () => {
    const onCheck = jest.fn();
    const props = nodeSeekProps({ onCheck, recoveryPending: true });
    const view = await render(<NodeSeekLoginHost {...props} />);
    const url = 'https://www.nodeseek.com/';
    const hint = {
      type: 'nodeseek-login',
      documentKey: `${url}:1234`,
      status: 'logged-in',
      hasChallengeMarker: false
    };
    await act(() => mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url } }));
    for (const payload of [
      { ...hint, documentKey: `${url}:0` },
      { ...hint, documentKey: 'https://evil.example/:1234' },
      { ...hint, type: 'yaohuo-login' },
      { ...hint, status: 'unknown' },
      { ...hint, hasChallengeMarker: true },
      { ...hint, hasChallengeMarker: undefined }
    ]) {
      await act(() => mockLoginWebViewProps.onMessage(webViewMessage(payload, url)));
    }
    await act(() => mockLoginWebViewProps.onMessage(webViewMessage(hint, 'https://evil.example/')));
    expect(onCheck).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('检测并继续'));
    await act(() => mockLoginWebViewProps.onMessage(webViewMessage(hint, url)));
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it('ignores NodeSeek callbacks after closing and reopening the panel', async () => {
    const onCheck = jest.fn();
    const onWebViewState = jest.fn();
    const props = nodeSeekProps({ onCheck, onWebViewState, recoveryPending: true });
    const view = await render(<NodeSeekLoginHost {...props} />);
    const old = mockLoginWebViewProps;
    const url = 'https://www.nodeseek.com/';
    await view.rerender(<NodeSeekLoginHost {...props} visible={false} />);
    await view.rerender(<NodeSeekLoginHost {...props} />);
    await act(() => {
      old.onMainFrameLoadStart({ nativeEvent: { url } });
      old.onMessage(nodeSeekLoginHint(url));
      old.onError({ nativeEvent: { description: '旧页面失败' } });
      old.onLoadEnd({ nativeEvent: { url } });
    });
    expectNoCalls({ onCheck, onWebViewState });
    expect(view.queryByText('NodeSeek 页面加载失败：旧页面失败')).toBeNull();
  });

  it('automatically checks an anonymous NodeSeek recovery once without treating load completion as success', async () => {
    const onCheck = jest.fn();
    const view = await render(nodeSeekLogin({ onCheck, recoveryPending: true }));
    const url = 'https://www.nodeseek.com/';
    await act(() => {
      mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url } });
      mockLoginWebViewProps.onLoadEnd({ nativeEvent: { url } });
    });
    expect(onCheck).not.toHaveBeenCalled();
    expect(view.getByLabelText('检测并继续')).toBeTruthy();
    await act(() => mockLoginWebViewProps.onMessage(nodeSeekLoginHint(url, { status: 'logged-out' })));
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it('does not resume automatic detection after backgrounding or a load error', async () => {
    const listeners: ((state: AppStateStatus) => void)[] = [];
    const subscription = jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
      listeners.push(listener);
      return { remove: jest.fn() };
    });
    try {
      const onCheck = jest.fn();
      const view = await render(nodeSeekLogin({ onCheck, recoveryPending: true }));
      const url = 'https://www.nodeseek.com/';
      const hint = nodeSeekLoginHint(url);
      await act(() => {
        mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url } });
        mockLoginWebViewProps.onError({ nativeEvent: { description: '断网' } });
        mockLoginWebViewProps.onMessage(hint);
      });
      expect(onCheck).not.toHaveBeenCalled();
      await act(() => {
        mockLoginWebViewProps.onMainFrameLoadStart({ nativeEvent: { url } });
        listeners.forEach((listener) => listener('background'));
        listeners.forEach((listener) => listener('active'));
        mockLoginWebViewProps.onMessage(hint);
      });
      expect(onCheck).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText('检测并继续'));
      expect(onCheck).toHaveBeenCalledTimes(1);
    } finally {
      subscription.mockRestore();
    }
  });

  it('settles on an explicit error', async () => {
    const view = await render(nodeSeekLogin({ loading: true }));

    await pressLabels(view, '模拟 WebView 加载失败', '模拟 WebView 消息');

    expect(view.getByText('NodeSeek 页面加载失败：断网')).toBeTruthy();
    expect(view.getByTestId('nodeseek-login-webview-settled')).toBeTruthy();
  });

  it('does not settle from an arbitrary third-party frame message', async () => {
    const view = await render(nodeSeekLogin({ loading: true }));

    await fireEvent.press(view.getByLabelText('模拟 WebView 消息'));

    expect(view.queryByTestId('nodeseek-login-webview-settled')).toBeNull();
  });

  it('shows linux.do block messages and keeps all verification actions available', async () => {
    const onCheckLinuxDoCookie = jest.fn();
    const onClearLinuxDoCookie = jest.fn();
    const onRequestCredentialFill = jest.fn();
    const onResetLinuxDoWebView = jest.fn();
    const props = linuxDoVerifyProps({
      onCheckLinuxDoCookie,
      onClearLinuxDoCookie,
      onRequestCredentialFill,
      onResetLinuxDoWebView,
      webViewBlockMessage: '当前环境禁止打开登录页'
    });
    const view = await render(<LinuxDoVerifyModal {...props} />);

    expect(view.getByText('当前环境禁止打开登录页')).toBeTruthy();
    expect(view.queryByTestId('mock-login-webview')).toBeNull();
    await pressLabels(view, '填入已保存登录信息', '检测登录', '清除登录', '刷新页面');
    expect(onRequestCredentialFill).toHaveBeenCalledTimes(1);
    expect(onCheckLinuxDoCookie).toHaveBeenCalledTimes(1);
    expect(onClearLinuxDoCookie).toHaveBeenCalledTimes(1);
    expect(onResetLinuxDoWebView).toHaveBeenCalledTimes(1);
  });
});
