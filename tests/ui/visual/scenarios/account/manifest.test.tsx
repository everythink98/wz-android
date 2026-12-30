import type { ReactElement } from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { act, fireEvent, render } from '../../../render';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { accountVisualScenarios } from './manifest';
import { expectTexts } from '../../../checks';

jest.mock('react-native-webview', () => require('../../../webViewMock').createWebViewMock({ testID: 'mock-webview' }));

function renderLargeScene(scene: ReactElement, theme: 'light' | 'dark') {
  const settings = { ...createEmptyReaderData().settings, uiFontScale: 1.4, theme };
  return render(
    <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
      {scene}
    </ReaderStyleProvider>
  );
}

describe('account visual scenarios', () => {
  it('keeps external authentication on device', () => {
    expect(accountVisualScenarios.find(({ id }) => id === 'account.webview.authentication')?.kind).toBe('device-only');
  });

  it.each([
    ['checking', 'light', '正在检测…'],
    ['result', 'dark', '返回原页面'],
    ['completed', 'light', '返回原页面'],
    ['blocked', 'dark', '重新验证']
  ] as const)(
    'renders the %s verification state in %s with large text and no website',
    async (state, theme, action) => {
      const scenario = accountVisualScenarios.find(({ id }) => id === `account.verification.${state}`);
      if (scenario?.kind !== 'rendered') throw new Error('Verification visual scene is missing');
      expect(scenario.capabilityIds).toEqual(['ACCOUNT-02']);
      const view = await renderLargeScene(scenario.render(), theme);
      expect(view.getByText('linux.do 安全验证')).toBeTruthy();
      expect(view.queryByTestId('mock-webview', { includeHiddenElements: true })).toBeNull();
      expect(view.getByRole('button', { name: action }).props.accessibilityState).toMatchObject({
        busy: state === 'checking',
        disabled: state === 'checking'
      });
      if (state === 'result') {
        expectTexts(view, '检测结果', '已恢复', '请求已过期，请返回原页面重试。');
      } else if (state === 'completed') {
        expectTexts(view, '验证已完成', '已恢复', '已同步');
      } else if (state === 'blocked') {
        expectTexts(view, '还需要一次验证', '仍被站点拦截');
      }
      await fireEvent.press(view.getByRole('button', { name: '关闭' }));
      expect(view.queryByText('linux.do 安全验证')).toBeNull();
    }
  );

  it.each([
    ['nodeseek', 'light', 'NodeSeek 登录 / 验证'],
    ['yaohuo', 'dark', '妖火登录']
  ] as const)('renders the %s login frame in %s with no website', async (site, theme, title) => {
    const scenario = accountVisualScenarios.find(({ id }) => id === `account.login.${site}.blocked`);
    if (scenario?.kind !== 'rendered') throw new Error('Login visual scene is missing');
    const view = await renderLargeScene(scenario.render(), theme);
    expect(view.getByText(title)).toBeTruthy();
    expect(view.getByText('代理设置正在应用，请稍候再试。')).toBeTruthy();
    expect(view.getByRole('button', { name: '检测登录' })).toBeTruthy();
    expect(view.getByRole('button', { name: '刷新页面' })).toBeTruthy();
    expect(view.getByRole('button', { name: '填入已保存登录信息' })).toBeTruthy();
    expect(view.queryByTestId('mock-webview', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '关闭' }));
    expect(view.queryByText(title)).toBeNull();
  });

  it.each([
    ['nodeseek.form', 'light', 'custom-login-account-input', '原站网页登录'],
    ['linuxdo.form', 'dark', 'custom-login-account-input', '浏览器授权登录'],
    ['yaohuo.form', 'light', 'custom-login-account-input', 'EngageLab，已选择'],
    ['linuxdo.two-factor', 'dark', 'two-factor-code-input', '改用原站网页登录']
  ] as const)('renders the %s form with %s large text and local controls only', async (id, theme, input, action) => {
    const scenario = accountVisualScenarios.find(({ id: scenarioId }) => scenarioId === `account.login.${id}`);
    if (scenario?.kind !== 'rendered') throw new Error('Login form visual scene is missing');
    const view = await renderLargeScene(scenario.render(), theme);
    expect(view.getByTestId(input).props.value).toBe('');
    expect(view.getByRole('button', { name: new RegExp(`^${action}`) })).toBeTruthy();
    expect(view.getByRole('button', { name: '关闭' })).toBeTruthy();
    expect(view.queryByTestId('mock-webview', { includeHiddenElements: true })).toBeNull();
  });

  it('reflows verifier choices when a narrow window uses larger text', async () => {
    const scenario = accountVisualScenarios.find(({ id }) => id === 'account.login.yaohuo.form');
    if (scenario?.kind !== 'rendered') throw new Error('Yaohuo login visual scene is missing');
    const original = Dimensions.get('window');
    Dimensions.set({ window: { ...original, width: 390, fontScale: 1 } });
    try {
      const settings = createEmptyReaderData().settings;
      const view = await render(
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
          {scenario.render()}
        </ReaderStyleProvider>
      );
      const direction = () =>
        StyleSheet.flatten(view.getByTestId('yaohuo-captcha-engine-rail').props.style).flexDirection;
      expect(direction()).toBe('row');
      await act(() => Dimensions.set({ window: { ...original, width: 320, fontScale: 1.4 } }));
      expect(direction()).toBe('column');
      expect(view.getByRole('button', { name: 'EngageLab，已选择' })).toBeTruthy();
      await view.unmount();
    } finally {
      await act(() => Dimensions.set({ window: original }));
    }
  });
});
