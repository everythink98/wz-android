import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, waitFor } from '../render';
import { actAndWait } from '../../helpers/actAndWait';
import { StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import { linuxDoSnapshot, renderUnifiedRuntime } from './loginRuntimeFixture';
import { waitForLinuxDoLoginInitialization } from '../../../src/features/account/linuxDoLoginInitialization';
import { LINUXDO_WEBVIEW_PROBE_SCRIPT } from '../../../src/sources/loginWebViewScripts';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import type { Fetcher } from '@/platform/network/request';
import { appQueryClient } from '@/platform/query/serverState';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { credentialVault } from '@/platform/storage/credentialVault';

import { createTheme } from '@/ui/theme/tokens';

import { createLoginWebViewFixture } from './loginWebViewFixture';
import { expectNoLabels, expectTexts } from '../checks';

const { views: mockMountedWebViews, mount: mockMountWebView, submitFixtureCredentials } = createLoginWebViewFixture();

jest.mock('react-native-webview', () =>
  (require('../webViewMock') as typeof import('../webViewMock')).createWebViewMock({
    defaultTestID: 'unnamed-webview',
    onLayoutSync: (testID, record) => mockMountWebView(testID, record)
  })
);

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: '_t=tok; _rt=ref' }))
}));

jest.mock('../../../src/features/account/linuxDoLoginInitialization', () => ({
  ...jest.requireActual<typeof import('../../../src/features/account/linuxDoLoginInitialization')>(
    '../../../src/features/account/linuxDoLoginInitialization'
  ),
  waitForLinuxDoLoginInitialization: jest.fn(async () => true)
}));

let secureStoreGetSpy: jest.SpiedFunction<typeof SecureStore.getItemAsync>;
let secureStoreDeleteSpy: jest.SpiedFunction<typeof SecureStore.deleteItemAsync>;

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  appQueryClient.clear();
  mockMountedWebViews.clear();
  secureStoreGetSpy = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
  secureStoreDeleteSpy = jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
  jest.mocked(setLinuxDoCookieResponseBarrier).mockReset().mockResolvedValue(undefined);
  jest.mocked(waitForLinuxDoLoginInitialization).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  secureStoreGetSpy.mockRestore();
  secureStoreDeleteSpy.mockRestore();
});

function savedDeviceCredential() {
  return jest
    .spyOn(credentialVault, 'getSummary')
    .mockImplementation(async (site) => ({ site, state: 'saved', hasCredential: true, protection: 'device' }));
}

describe('UnifiedLoginModal site login and GitHub OAuth', () => {
  it.each([
    { site: 'linuxdo' as const, expectedTitle: 'linux.do 登录', expectChallengeAction: true },
    { site: 'nodeseek' as const, expectedTitle: 'NodeSeek 登录 / 验证', expectChallengeAction: false },
    { site: 'yaohuo' as const, expectedTitle: '妖火登录', expectChallengeAction: false }
  ])(
    'shows the site login layout, styles, left-aligned toolbar, footer, back button, and zero nested Modals for $site',
    async ({ site, expectedTitle, expectChallengeAction }) => {
      const getSummary = savedDeviceCredential();
      const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
      const mode = site === 'nodeseek' ? 'dark' : 'light';
      const theme = createTheme({ theme: mode });

      const { view, runtime } = await renderUnifiedRuntime(site, fetcher, { proxyEnabled: true }, { mode });
      try {
        await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
        expect(await view.findByTestId('custom-login-form-view')).toBeTruthy();
        expect(view.queryByTestId('login-webview')).toBeNull();
        await fireEvent.press(view.getByTestId('login-method-site-webview'));
        await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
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

        const modals = view.root?.queryAll((node) => String(node.type) === 'Modal') ?? [];
        expect(modals).toHaveLength(1);
        expect(modals[0]?.props.hardwareAccelerated).toBe(true);
        expect(modals[0]?.props.backdropColor).toBe(theme.surface);

        // Site login title and sessionSummary subtitle (without custom-form proxy suffix).
        expect(view.getByText(expectedTitle)).toBeTruthy();
        const expectedSubtitle = runtime().read.accountSessionViewModels[site].summaryLabel;
        expect(view.getByText(expectedSubtitle)).toBeTruthy();
        expect(view.queryByText(/已启用代理/)).toBeNull();

        expect(StyleSheet.flatten(view.getByTestId('unified-login-header').props.style)).toMatchObject({
          minHeight: 64,
          paddingLeft: 8,
          paddingRight: 8
        });
        for (const id of ['unified-login-back', 'unified-login-close']) {
          expect(StyleSheet.flatten(view.getByTestId(id).props.style).borderWidth ?? 0).toBe(0);
        }

        const scrollViews = view.root?.queryAll((node) => node.props.horizontal === true) ?? [];
        expect(scrollViews).toHaveLength(1);
        const toolbar = StyleSheet.flatten(scrollViews[0]!.props.contentContainerStyle);
        expect(toolbar.justifyContent ?? 'flex-start').toBe('flex-start');
        expect(view.getByLabelText('填入已保存登录信息')).toHaveStyle({ backgroundColor: 'transparent' });
        expect(view.getByTestId('site-login-webview-clear-button')).toHaveStyle({ backgroundColor: 'transparent' });
        expect(view.getByText('清除登录')).toHaveStyle({ color: theme.danger });

        if (expectChallengeAction) {
          const challengeButton = view.getByLabelText('网站验证');
          expect(challengeButton).toHaveStyle({ backgroundColor: 'transparent' });
        } else {
          expect(view.queryByLabelText('网站验证')).toBeNull();
        }

        expect(view.getByTestId('login-webview-content')).toBeTruthy();
        expect(view.getByText('正在打开登录页面…')).toBeTruthy();

        const webView = view.getByTestId('login-webview');
        await fireEvent(webView, 'loadEnd', {
          nativeEvent: {
            url: String((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri)
          }
        });
        expect(view.queryByText('正在打开登录页面…')).toBeNull();
        if (site === 'yaohuo') expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();

        const checkButton = view.getByTestId('site-login-webview-check-button');
        expect(checkButton.parent).toHaveStyle({ flex: 1 });
        expect(checkButton).toHaveStyle({
          backgroundColor: theme.dark ? theme.primary : theme.primaryStrong
        });
        expect(view.getByText('检测登录')).toBeTruthy();
        expect(view.getByTestId('site-login-webview-refresh-button')).toBeTruthy();

        await fireEvent.press(view.getByTestId('unified-login-back'));
        await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
        expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
      } finally {
        getSummary.mockRestore();
        await view.unmount();
      }
    }
  );

  it('keeps the current page error through loadEnd and ignores old page events after refresh', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' }));
      await fireEvent.press(await view.findByTestId('login-method-site-webview'));
      const page = await view.findByTestId('login-webview');
      const { onError, onLoadEnd } = page.props;
      const failure = { nativeEvent: { code: -2, description: '页面暂时不可用' } };
      await actAndWait(() => {
        onError(failure);
        onLoadEnd(failure);
      });
      expect(view.getByText(/页面暂时不可用/)).toBeTruthy();
      expect(view.queryByText('正在打开登录页面…')).toBeNull();

      await fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
      expect(view.queryByText(/页面暂时不可用/)).toBeNull();
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();
      const refreshed = view.getByTestId('login-webview');
      await fireEvent(refreshed, 'loadEnd', { nativeEvent: { url: refreshed.props.source.uri } });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      await actAndWait(() => {
        onError(failure);
        onLoadEnd(failure);
      });
      expect(view.queryByText(/页面暂时不可用/)).toBeNull();
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('opens https://cdk.linux.do/login on 网站验证 in linux.do site login, keeps 填入 visible, and resets after going back', async () => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const getSummary = savedDeviceCredential();
    const fetcher = jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 7, username: 'alice' } }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {}, { mode: 'light' });
    try {
      await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await fireEvent.press(await view.findByTestId('login-method-site-webview'));
      await waitFor(() => expect(view.getByTestId('login-webview')).toBeTruthy());
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://linux.do/login'
      );

      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://linux.do/login' }
      });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();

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

      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://cdk.linux.do/login' }
      });
      expect(view.queryByText('正在打开登录页面…')).toBeNull();
      expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();
      await fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://cdk.linux.do/login'
      );
      expect(view.getByText('正在打开登录页面…')).toBeTruthy();

      await fireEvent.press(view.getByTestId('unified-login-back'));
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      await fireEvent.press(view.getByTestId('login-method-site-webview'));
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

  it('allows an explicit email web fallback without exposing saved passwords or replaying the redirect query', async () => {
    const getSummary = savedDeviceCredential();
    const fetcher = jest.fn<Fetcher>(async () => new Response('<html>not logged in</html>'));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher, {}, { mode: 'light' });
    const theme = createTheme({ theme: 'light' });
    try {
      await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' }));
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      const finish = await submitFixtureCredentials('nodeseek', view, 'ns_alice');
      await finish({
        outcome: 'require-email',
        targetUrl: '/emailSignIn.html?email=reader%40example.org'
      });

      expect(view.getByLabelText('邮箱地址').props.value).toBe('reader@example.org');
      expect(view.queryByLabelText('填入已保存登录信息')).toBeNull();
      await fireEvent.press(view.getByText('原站网页登录'));
      await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://www.nodeseek.com/emailSignIn.html'
      );
      expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();
      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://www.nodeseek.com/emailSignIn.html' }
      });
      expect(view.getByLabelText('填入已保存登录信息')).toBeDisabled();

      await fireEvent.press(view.getByTestId('site-login-webview-check-button'));
      expect(await view.findByTestId('login-confirmation-pending')).toBeTruthy();
      expect(view.getByText(/暂时无法确认登录状态/)).toHaveStyle({ color: theme.muted });
      expect(view.getByRole('button', { name: '重新核对当前账号' })).toBeEnabled();
      expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
      expect(view.queryByLabelText('邮箱验证码')).toBeNull();
    } finally {
      getSummary.mockRestore();
      await view.unmount();
    }
  });

  it('shows github_oauth without actions toolbar and with GitHub loading copy', async () => {
    const getSummary = savedDeviceCredential();
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {}, { mode: 'light' });
    try {
      await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await fireEvent.press(await view.findByTestId('login-method-github-oauth'));
      await waitFor(() => expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy());

      expectTexts(view, '应用内 GitHub 登录', '完成 GitHub 授权后将自动返回主站，支持切后台确认 2FA');

      expect(view.root?.queryAll((node) => String(node.type) === 'Modal')).toHaveLength(1);
      expect(view.getByTestId('unified-login-header')).toBeTruthy();
      expect(view.getByTestId('unified-login-back')).toBeTruthy();
      expect(view.getByTestId('unified-login-close')).toBeTruthy();

      expectNoLabels(view, '填入已保存登录信息', '网站验证');
      expect(view.queryByTestId('site-login-webview-clear-button')).toBeNull();
      expect(view.root?.queryAll((node) => node.props.horizontal === true)).toHaveLength(0);

      expect(view.getByText('正在打开 GitHub 授权页面…')).toBeTruthy();
      expect(view.getByTestId('site-login-webview-check-button')).toBeTruthy();
      expect(view.getByTestId('site-login-webview-refresh-button')).toBeTruthy();

      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', {
        nativeEvent: { url: 'https://github.com/login' }
      });
      expect(view.queryByText('正在打开 GitHub 授权页面…')).toBeNull();

      await fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
      expect(view.getByText('正在打开 GitHub 授权页面…')).toBeTruthy();

      await fireEvent.press(view.getByTestId('unified-login-back'));
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
    } finally {
      getSummary.mockRestore();
      await view.unmount();
    }
  });
});
