import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { ArrowLeft, KeyRound, LogOut, RefreshCw, ShieldCheck } from 'lucide-react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { Source } from '@/domain/forum/models';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { waitForLinuxDoLoginInitialization } from '@/platform/network/linuxDoLoginInitialization';
import { LINUXDO_WEBVIEW_PROBE_SCRIPT } from '@/platform/network/loginWebViewScripts';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import type { Fetcher } from '@/platform/network/request';
import { appQueryClient } from '@/platform/query/serverState';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { credentialVault } from '@/platform/storage/credentialVault';
import { IconButton } from '@/ui/controls/ButtonControls';
import { LoginWebViewAction, LoginWebViewModal, LoginWebViewSurface } from '@/ui/navigation/LoginWebViewModal';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { seedLinuxDoAccount } from '../seedLinuxDoAccount';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';

type MockWebViewRecord = {
  testID: string;
  props: Record<string, unknown>;
  injectJavaScript: jest.Mock<(script: string) => void>;
};

let mockMountedWebViews: Map<string, MockWebViewRecord> = new Map();

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 })
}));

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    WebView: ReactModule.forwardRef(function MockWebView(
      props: Record<string, unknown>,
      ref: React.ForwardedRef<unknown>
    ) {
      const testID = typeof props.testID === 'string' ? props.testID : 'unnamed-webview';
      const injectJavaScript = ReactModule.useMemo(() => jest.fn(), []);
      ReactModule.useImperativeHandle(
        ref,
        () => ({
          stopLoading: jest.fn(),
          injectJavaScript,
          reload: jest.fn(),
          postMessage: jest.fn()
        }),
        [injectJavaScript]
      );
      ReactModule.useLayoutEffect(() => {
        const record: MockWebViewRecord = { testID, props, injectJavaScript };
        mockMountedWebViews.set(testID, record);
        return () => {
          if (mockMountedWebViews.get(testID) === record) {
            mockMountedWebViews.delete(testID);
          }
        };
      }, [injectJavaScript, props, testID]);
      return ReactModule.createElement(NativeView, { ...props, testID });
    })
  };
});

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: '_t=tok; _rt=ref' }))
}));

jest.mock('@/platform/network/linuxDoLoginInitialization', () => ({
  waitForLinuxDoLoginInitialization: jest.fn(async () => true)
}));

type HarnessProps = {
  mode?: 'light' | 'dark';
  proxyEnabled?: boolean;
  webViewBlockMessage?: string;
};

async function renderUnifiedRuntime(
  site: 'linuxdo' | 'nodeseek' | 'yaohuo',
  fetcher: Fetcher,
  initialProps: HarnessProps = {}
) {
  const notify = jest.fn();
  let runtime!: ReturnType<typeof useAccountRuntime>;
  const enabledSources: readonly Source[] = [site];
  const liveProxyState = {
    mode: (initialProps.proxyEnabled ? 'proxy' : 'system') as 'proxy' | 'system',
    applyKind: (initialProps.webViewBlockMessage ? 'loading' : 'applied') as 'loading' | 'applied',
    blockMessage: initialProps.webViewBlockMessage ?? ''
  };
  const readCurrentNetworkProxyStatus = () => ({ ...liveProxyState });

  function Harness(props: HarnessProps) {
    const mode = props.mode ?? 'light';
    const settings = resolveReaderStyleSettings({ ...createEmptyReaderData().settings, theme: mode });
    const theme = createTheme({ theme: mode });
    liveProxyState.mode = props.proxyEnabled ? 'proxy' : 'system';
    liveProxyState.applyKind = props.webViewBlockMessage ? 'loading' : 'applied';
    liveProxyState.blockMessage = props.webViewBlockMessage ?? '';
    runtime = useAccountRuntime({
      appActive: true,
      enabledSources,
      fetcher,
      initialAuthDeepLinkSettled: true,
      loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
      notify,
      nodeSeekRecoveryThreshold: 1,
      openUser: async () => undefined,
      proxyEnabled: props.proxyEnabled,
      readCurrentNetworkProxyStatus,
      ready: true,
      screen: 'more',
      webViewBlockMessage: props.webViewBlockMessage ?? ''
    });
    return <ReaderStyleProvider value={{ settings, theme }}>{runtime.hosts.element}</ReaderStyleProvider>;
  }

  const view = await settleLocalIdentityRestore(site, () =>
    render(<Harness {...initialProps} />, { wrapper: QueryTestWrapper })
  );
  await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
  return {
    view,
    runtime: () => runtime,
    notify,
    rerender: (nextProps: HarnessProps) => view.rerender(<Harness {...initialProps} {...nextProps} />)
  };
}

function emitWebViewMessage(testID: string, url: string, payload: Record<string, unknown>) {
  const record = mockMountedWebViews.get(testID);
  if (!record) {
    throw new Error(`Expected mounted WebView "${testID}", mounted: [${[...mockMountedWebViews.keys()].join(', ')}]`);
  }
  const onMessage = record.props.onMessage as
    ((event: { nativeEvent: { data: string; url: string } }) => void) | undefined;
  if (!onMessage) {
    throw new Error(`WebView "${testID}" has no onMessage prop`);
  }
  onMessage({ nativeEvent: { url, data: JSON.stringify(payload) } });
}

function extractStage1Nonce(testID: string): string {
  const record = mockMountedWebViews.get(testID);
  if (!record) throw new Error(`Missing Stage 1 WebView ${testID}`);
  const html = String((record.props.source as { html?: string })?.html || '');
  const match = /const nonce = ("[^"]+")/.exec(html);
  if (!match) throw new Error(`Could not extract nonce from ${testID}`);
  return JSON.parse(match[1]) as string;
}

function extractStage2AttemptId(testID = 'stage2-clean-submit-webview'): string {
  const record = mockMountedWebViews.get(testID);
  if (!record) throw new Error(`Missing Stage 2 WebView ${testID}`);
  const html = String((record.props.source as { html?: string })?.html || '');
  const match = /attemptId:\s*("[^"]+")/.exec(html);
  if (!match) throw new Error(`Could not extract attemptId from ${testID}`);
  return JSON.parse(match[1]) as string;
}

let secureStoreGetSpy: jest.SpiedFunction<typeof SecureStore.getItemAsync>;
let secureStoreDeleteSpy: jest.SpiedFunction<typeof SecureStore.deleteItemAsync>;

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  appQueryClient.clear();
  mockMountedWebViews = new Map();
  secureStoreGetSpy = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
  secureStoreDeleteSpy = jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
  jest.mocked(setLinuxDoCookieResponseBarrier).mockReset().mockResolvedValue(undefined);
  jest.mocked(waitForLinuxDoLoginInitialization).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  secureStoreGetSpy.mockRestore();
  secureStoreDeleteSpy.mockRestore();
});

describe('LoginWebViewSurface single source of truth', () => {
  it('adjusts header left padding only when backAction is provided and keeps LoginWebViewModal intact', async () => {
    const onClose = jest.fn();
    const onBack = jest.fn();
    const view = await render(
      <LoginWebViewSurface
        containerTestID="surface-root"
        headerTestID="surface-header"
        closeTestID="surface-close"
        title="linux.do 登录"
        subtitle="未登录"
        loading
        loadingText="正在打开登录页面…"
        error="网络异常"
        onClose={onClose}
        actions={
          <>
            <LoginWebViewAction icon={KeyRound} label="填入已保存登录信息" displayLabel="填入" onPress={jest.fn()} />
            <LoginWebViewAction icon={LogOut} label="清除登录" danger onPress={jest.fn()} />
          </>
        }
        primaryAction={<LoginWebViewAction icon={ShieldCheck} primary label="检测登录" onPress={jest.fn()} />}
        refreshAction={<LoginWebViewAction icon={RefreshCw} label="刷新页面" displayLabel="" onPress={jest.fn()} />}
      >
        <View testID="surface-child" />
      </LoginWebViewSurface>
    );
    try {
      expect(StyleSheet.flatten(view.getByTestId('surface-header').props.style)).toMatchObject({
        minHeight: 64,
        paddingLeft: 20,
        paddingRight: 8
      });
      expect(view.getByTestId('login-webview-content')).toBeTruthy();
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();
      expect(view.getByText('网络异常')).toBeTruthy();
      expect(view.root?.queryAll((node) => String(node.type) === 'Modal')).toHaveLength(0);

      await view.rerender(
        <LoginWebViewSurface
          containerTestID="surface-root"
          headerTestID="surface-header"
          closeTestID="surface-close"
          backAction={<IconButton testID="surface-back" icon={ArrowLeft} iconOnly label="返回" onPress={onBack} />}
          title="linux.do 登录"
          subtitle="未登录"
          loading={false}
          loadingText="正在打开登录页面…"
          onClose={onClose}
        >
          <View testID="surface-child" />
        </LoginWebViewSurface>
      );
      expect(StyleSheet.flatten(view.getByTestId('surface-header').props.style)).toMatchObject({
        minHeight: 64,
        paddingLeft: 8,
        paddingRight: 8
      });
      await fireEvent.press(view.getByTestId('surface-back'));
      await fireEvent.press(view.getByTestId('surface-close'));
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }

    const modalView = await render(
      <LoginWebViewModal
        visible
        title="站点登录"
        subtitle="未登录"
        loading
        loadingText="正在打开登录页面…"
        onClose={onClose}
      >
        <Text>Modal Body</Text>
      </LoginWebViewModal>
    );
    try {
      const modals = modalView.root?.queryAll((node) => String(node.type) === 'Modal') ?? [];
      expect(modals).toHaveLength(1);
      expect(modals[0]?.props.hardwareAccelerated).toBe(true);
      expect(modalView.getByTestId('login-webview-content')).toBeTruthy();
      expect(modalView.getByText('正在打开登录页面…')).toBeTruthy();
    } finally {
      await modalView.unmount();
    }
  });
});

describe('UnifiedLoginModal restored legacy compatibility mode', () => {
  it.each([
    { site: 'linuxdo' as const, expectedTitle: 'linux.do 登录', expectChallengeAction: true },
    { site: 'nodeseek' as const, expectedTitle: 'NodeSeek 登录 / 验证', expectChallengeAction: false },
    { site: 'yaohuo' as const, expectedTitle: '妖火登录', expectChallengeAction: false }
  ])(
    'restores exact legacy layout, styles, left-aligned toolbar, footer, back button, and zero nested Modals for $site',
    async ({ site, expectedTitle, expectChallengeAction }) => {
      const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (target) => ({
        site: target,
        state: 'saved',
        hasCredential: true,
        protection: 'device'
      }));
      const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
      const mode = site === 'nodeseek' ? 'dark' : 'light';
      const theme = createTheme({ theme: mode });

      const { view, runtime } = await renderUnifiedRuntime(site, fetcher, { mode, proxyEnabled: true });
      try {
        await act(async () => {
          await runtime().center.handleAccountCenterCommand({ type: 'open-login', site });
        });
        expect(await view.findByTestId('custom-login-form-view')).toBeTruthy();
        expect(view.queryByTestId('login-webview')).toBeNull();
        await fireEvent.press(view.getByTestId('login-method-legacy-webview'));
        await waitFor(() => expect(view.getByTestId('unified-login-legacy-webview')).toBeTruthy());
        if (site === 'yaohuo') {
          expect(mockMountedWebViews.get('login-webview')?.props.source).toEqual({
            uri: 'https://www.yaohuo.me/waplogin.aspx?siteid=1000'
          });
          expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();
          await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
            nativeEvent: { url: 'https://www.yaohuo.me/waplogin.aspx' }
          });
          expect(view.getByLabelText('填入已保存登录信息')).toBeEnabled();
          await fireEvent.press(view.getByLabelText('妖火首页'));
          expect(mockMountedWebViews.get('login-webview')?.props.source).toEqual({ uri: 'https://www.yaohuo.me/' });
          expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();
        } else {
          expect(view.queryByLabelText('妖火首页')).toBeNull();
        }

        // Single Modal (zero nested Modals) with hardwareAccelerated and theme surface backdrop.
        const modals = view.root?.queryAll((node) => String(node.type) === 'Modal') ?? [];
        expect(modals).toHaveLength(1);
        expect(modals[0]?.props.hardwareAccelerated).toBe(true);
        expect(modals[0]?.props.backdropColor).toBe(theme.surface);

        // Exact legacy title and sessionSummary subtitle (without custom-form proxy suffix).
        expect(view.getByText(expectedTitle)).toBeTruthy();
        const expectedSubtitle = runtime().read.accountSessionViewModels[site].summaryLabel;
        expect(view.getByText(expectedSubtitle)).toBeTruthy();
        expect(view.queryByText(/已启用代理/)).toBeNull();

        // Exact header metrics with back action & borderless back/close buttons.
        expect(StyleSheet.flatten(view.getByTestId('unified-login-header').props.style)).toMatchObject({
          minHeight: 64,
          paddingLeft: 8,
          paddingRight: 8
        });
        expect(view.getByTestId('unified-login-back')).toBeTruthy();
        expect(view.getByTestId('unified-login-close')).toBeTruthy();

        // Exact left-aligned horizontal ScrollView toolbar with transparent LoginWebViewActions.
        const scrollViews = view.root?.queryAll((node) => node.props.horizontal === true) ?? [];
        expect(scrollViews).toHaveLength(1);
        expect(view.getByLabelText('填入已保存登录信息')).toHaveStyle({ backgroundColor: 'transparent' });
        expect(view.getByTestId('legacy-webview-clear-button')).toHaveStyle({ backgroundColor: 'transparent' });
        expect(view.getByText('清除登录')).toHaveStyle({ color: theme.danger });

        if (expectChallengeAction) {
          const challengeButton = view.getByLabelText('网站验证');
          expect(challengeButton).toBeTruthy();
          expect(challengeButton).toHaveStyle({ backgroundColor: 'transparent' });
        } else {
          expect(view.queryByLabelText('网站验证')).toBeNull();
        }

        // Floating loading pill appears on mount and hides on loadEnd.
        expect(view.getByTestId('login-webview-content')).toBeTruthy();
        expect(view.getByText('正在打开登录页面…')).toBeTruthy();

        const webView = view.getByTestId('login-webview');
        await fireEvent(webView, 'loadEnd', {
          nativeEvent: {
            url: String((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri)
          }
        });
        expect(view.queryByText('正在打开登录页面…')).toBeNull();

        // Footer primary button (solid flex:1) + refresh IconButton.
        const checkButton = view.getByTestId('legacy-webview-check-button');
        expect(checkButton).toHaveStyle({
          backgroundColor: theme.dark ? theme.primary : theme.primaryStrong
        });
        expect(view.getByText('检测登录')).toBeTruthy();
        expect(view.getByTestId('legacy-webview-refresh-button')).toBeTruthy();

        // Back button returns cleanly to the custom login form.
        await fireEvent.press(view.getByTestId('unified-login-back'));
        await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
        expect(view.queryByTestId('unified-login-legacy-webview')).toBeNull();
      } finally {
        getSummary.mockRestore();
        await view.unmount();
      }
    }
  );

  it('opens https://cdk.linux.do/login on 网站验证 in linux.do legacy mode, keeps 填入 visible, and resets after going back', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => ({
      site,
      state: 'saved',
      hasCredential: true,
      protection: 'device'
    }));
    const fetcher = jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 7, username: 'alice' } }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await waitFor(() => expect(view.getByTestId('login-webview')).toBeTruthy());
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://linux.do/login'
      );

      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://linux.do/login' }
      });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();

      // Press 网站验证 -> loads https://cdk.linux.do/login with probe script and floating loading pill.
      await fireEvent.press(view.getByLabelText('网站验证'));
      await waitFor(() =>
        expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
          'https://cdk.linux.do/login'
        )
      );
      expect(mockMountedWebViews.get('login-webview')?.props.injectedJavaScript).toBe(LINUXDO_WEBVIEW_PROBE_SCRIPT);
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      // 填入 remains visible (disabled) even on non-loginUrl cdk.linux.do/login.
      expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();

      // Refresh stays on https://cdk.linux.do/login.
      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://cdk.linux.do/login' }
      });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      await fireEvent.press(view.getByTestId('legacy-webview-refresh-button'));
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://cdk.linux.do/login'
      );
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      // Returning to form and re-entering legacy mode resets back to https://linux.do/login.
      await fireEvent.press(view.getByTestId('unified-login-back'));
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      await fireEvent.press(view.getByTestId('login-method-legacy-webview'));
      await waitFor(() =>
        expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
          'https://linux.do/login'
        )
      );
    } finally {
      getSummary.mockRestore();
      await view.unmount();
    }
  });

  it('tracks floating loading pill across mainFrameLoadStart/loadEnd/error/renderProcessGone/refresh and renders errorBox', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime, rerender } = await renderUnifiedRuntime('yaohuo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo' });
      });
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      const webView = await view.findByTestId('login-webview');

      const firstDocument = mockMountedWebViews.get('login-webview')!;
      expect(firstDocument.props.userAgent).toBeUndefined();
      expect(firstDocument.props.injectedJavaScript).toBeUndefined();

      // Starts loading on mount.
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      // Finishes loading on loadEnd.
      await fireEvent(webView, 'loadEnd', { nativeEvent: { url: 'https://www.yaohuo.me/waplogin.aspx?siteid=1000' } });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();

      expect(firstDocument.injectJavaScript).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();

      // Resumes loading on mainFrameLoadStart, stops on onError and shows errorBox.
      await fireEvent(webView, 'mainFrameLoadStart', { nativeEvent: { url: 'https://www.yaohuo.me/waplogin.aspx' } });
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      await fireEvent(webView, 'error', { nativeEvent: { description: 'net::ERR_CONNECTION_TIMED_OUT' } });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      expect(view.getByText('登录页面加载失败：net::ERR_CONNECTION_TIMED_OUT')).toBeTruthy();

      // Refresh clears errorBox and shows loading pill again.
      await fireEvent.press(view.getByTestId('legacy-webview-refresh-button'));
      expect(view.queryByText(/net::ERR_CONNECTION_TIMED_OUT/)).toBeNull();
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      await act(() =>
        (firstDocument.props.onError as (event: unknown) => void)({ nativeEvent: { description: '旧页面错误' } })
      );
      expect(view.queryByText(/旧页面错误/)).toBeNull();
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      // onRenderProcessGone hides loading pill and renders errorBox.
      await fireEvent(view.getByTestId('login-webview'), 'renderProcessGone', {});
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      expect(view.getByText('登录页面已停止，请点击刷新重试。')).toBeTruthy();

      // webViewBlockMessage hides loading pill and shows block error in errorBox.
      await fireEvent.press(view.getByTestId('legacy-webview-refresh-button'));
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();
      await rerender({ webViewBlockMessage: '代理切换中，请稍候。' });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      expect(view.getByText('代理切换中，请稍候。')).toBeTruthy();
      expect(view.queryByTestId('login-webview')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('shows email guidance until the submitted login needs a read-only identity retry', async () => {
    const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => ({
      site,
      state: 'saved',
      hasCredential: true,
      protection: 'device'
    }));
    const fetcher = jest.fn<Fetcher>(async () => new Response('<html>not logged in</html>'));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    const theme = createTheme({ theme: 'light' });
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'ns_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ns-secret');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-email-hint',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'redirect-legacy',
          writeSent: true,
          reason: 'nodeseek-email-signin',
          targetUrl: '/emailSignIn.html?token=abc123',
          message: '请完成邮箱验证以继续登录。'
        });
      });

      await waitFor(() => expect(view.getByTestId('unified-login-legacy-webview')).toBeTruthy());
      const promptNode = view.getByText('请完成邮箱验证以继续登录。');
      expect(promptNode).toHaveStyle({ color: theme.muted });
      // 填入 button stays visible even though URL is /emailSignIn.html (not matching loginUrl).
      expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();

      await fireEvent.press(view.getByTestId('legacy-webview-check-button'));
      expect(await view.findByTestId('login-confirmation-pending')).toBeTruthy();
      expect(view.getByText(/暂时无法确认登录状态/)).toHaveStyle({ color: theme.muted });
      expect(view.getByRole('button', { name: '重新核对当前账号' })).toBeEnabled();
      expect(view.queryByTestId('unified-login-legacy-webview')).toBeNull();
      expect(view.queryByText('请完成邮箱验证以继续登录。')).toBeNull();
    } finally {
      getSummary.mockRestore();
      await view.unmount();
    }
  });

  it('restores exact legacy github_oauth appearance without actions toolbar and with GitHub loading copy', async () => {
    const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => ({
      site,
      state: 'saved',
      hasCredential: true,
      protection: 'device'
    }));
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await fireEvent.press(await view.findByTestId('login-method-github-oauth'));
      await waitFor(() => expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy());

      // Exact title & subtitle matching LinuxDoVerifyModal githubAuthMode.
      expect(view.getByText('应用内 GitHub 登录')).toBeTruthy();
      expect(view.getByText('完成 GitHub 授权后将自动返回主站，支持切后台确认 2FA')).toBeTruthy();

      // Zero nested Modals; header, back, and close testIDs preserved.
      expect(view.root?.queryAll((node) => String(node.type) === 'Modal')).toHaveLength(1);
      expect(view.getByTestId('unified-login-header')).toBeTruthy();
      expect(view.getByTestId('unified-login-back')).toBeTruthy();
      expect(view.getByTestId('unified-login-close')).toBeTruthy();

      // Actions toolbar is completely omitted in github_oauth (matching LinuxDoVerifyModal.tsx:139).
      expect(view.queryByLabelText('填入已保存登录信息')).toBeNull();
      expect(view.queryByLabelText('网站验证')).toBeNull();
      expect(view.queryByTestId('legacy-webview-clear-button')).toBeNull();
      expect(view.root?.queryAll((node) => node.props.horizontal === true)).toHaveLength(0);

      // GitHub OAuth floating loading pill & footer actions.
      expect(view.getByText('正在打开 GitHub 授权页面…')).toBeTruthy();
      expect(view.getByTestId('legacy-webview-check-button')).toBeTruthy();
      expect(view.getByTestId('legacy-webview-refresh-button')).toBeTruthy();

      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://github.com/login' }
      });
      expect(view.queryByText('正在打开 GitHub 授权页面…')).toBeNull();

      await fireEvent.press(view.getByTestId('legacy-webview-refresh-button'));
      expect(view.getByText('正在打开 GitHub 授权页面…')).toBeTruthy();

      // Back returns to custom_form cleanly.
      await fireEvent.press(view.getByTestId('unified-login-back'));
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
    } finally {
      getSummary.mockRestore();
      await view.unmount();
    }
  });
});
