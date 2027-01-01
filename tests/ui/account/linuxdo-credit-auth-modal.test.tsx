import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createRef } from 'react';
import { AppState, Text } from 'react-native';
import * as networkProxy from '@/platform/network/networkProxy';
import { renderHook } from '@testing-library/react-native';
import { WebView } from 'react-native-webview';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { useLinuxDoCreditAuthController } from '@/features/account/useLinuxDoCreditAuthController';
import { confirmedSessionSnapshot } from '../../helpers/accountSessions';
import { AppWebView } from '@/ui/AppWebView';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { act, fireEvent, render } from '../render';

const mockShouldStartLoadWithLockIdentifier = jest.fn<(shouldStart: boolean, lockIdentifier: number) => void>();
const mockReload = jest.fn();

jest.mock('react-native-webview/lib/NativeRNCWebViewModule', () => ({
  __esModule: true,
  default: {
    shouldStartLoadWithLockIdentifier: (shouldStart: boolean, lockIdentifier: number) =>
      mockShouldStartLoadWithLockIdentifier(shouldStart, lockIdentifier)
  }
}));

jest.mock('react-native-webview/lib/RNCWebViewNativeComponent', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  const RNCWebView = ReactModule.forwardRef(function MockRNCWebView(
    props: Record<string, unknown>,
    ref: React.ForwardedRef<unknown>
  ) {
    ReactModule.useImperativeHandle(ref, () => ({ nativeTag: 1 }), []);
    return ReactModule.createElement(NativeView, { ...props, testID: 'rnc-native-webview' });
  });
  return {
    __esModule: true,
    default: RNCWebView,
    Commands: {
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => mockReload(),
      stopLoading: () => undefined,
      injectJavaScript: () => undefined,
      requestFocus: () => undefined,
      postMessage: () => undefined,
      loadUrl: () => undefined,
      clearFormData: () => undefined,
      clearCache: () => undefined,
      clearHistory: () => undefined
    }
  };
});

jest.mock('react-native-webview', () => {
  const ActualAndroidWebView = jest.requireActual<{ default: unknown }>(
    'react-native-webview/lib/WebView.android'
  ).default;
  return {
    __esModule: true,
    default: ActualAndroidWebView,
    WebView: ActualAndroidWebView
  };
});

import { LinuxDoCreditAuthModal } from '@/features/account/components/LinuxDoCreditAuthModal';

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styleSettings = resolveReaderStyleSettings(readerData.settings);
const accountHostStyles = createAccountHostStyles(theme, styleSettings);

function createSyntheticEvent<T extends Record<string, unknown>>(nativeEvent: T) {
  let defaultPrevented = false;
  return {
    nativeEvent,
    persist: jest.fn(),
    preventDefault: jest.fn(() => {
      defaultPrevented = true;
    }),
    isDefaultPrevented: () => defaultPrevented
  };
}

function navigationEvent(url: string, overrides: Record<string, unknown> = {}) {
  return createSyntheticEvent({
    url,
    loading: false,
    title: '',
    canGoBack: false,
    canGoForward: false,
    lockIdentifier: 0,
    navigationType: 'other',
    ...overrides
  });
}

function httpErrorEvent(url: string, statusCode: number, description: string) {
  return navigationEvent(url, { statusCode, description });
}

function loadErrorEvent(url: string, code: number, description: string) {
  return navigationEvent(url, { code, description });
}

function emitMainFrameLoadStart(
  nativeWebView: { props: Record<string, unknown> },
  url: string,
  overrides: Record<string, unknown> = {}
) {
  const handler = nativeWebView.props.onMainFrameLoadStart;
  expect(typeof handler).toBe('function');
  (handler as (event: unknown) => void)(navigationEvent(url, { loading: true, ...overrides }));
}

describe('AppWebView main frame errors', () => {
  const uri = 'https://reader.example.test';
  const props = { source: { uri }, intent: { purpose: 'verification', origins: [uri] } } as const;
  const domain = 'RNCWebViewMainFrameRejected';
  const message = '无法在应用内确认此验证页面，请重试或打开官网。';

  it('only translates policy rejections on the default error page, even with the same code', async () => {
    const view = await render(<AppWebView {...props} />);
    const report = view.getByTestId('rnc-native-webview').props.onLoadingError;
    await act(() => report(loadErrorEvent(uri, -10, 'net::ERR_UNKNOWN_URL_SCHEME')));
    expect(view.getByText(/net::ERR_UNKNOWN_URL_SCHEME/)).toBeTruthy();
    await act(() => report(navigationEvent(uri, { domain, code: -10, description: 'Blocked' })));
    expect(view.getByText(message, { exact: false })).toBeTruthy();
    expect(view.queryByText(domain, { exact: false })).toBeNull();
  });

  it.each([true, false])('keeps the event and respects custom error handling (cancel=%s)', async (cancel) => {
    const rejected = navigationEvent(uri, { domain, code: -10, description: 'Blocked' });
    const received: string[] = [];
    const view = await render(
      <AppWebView
        {...props}
        onError={(event) => {
          expect(event).toBe(rejected);
          received.push(`error ${event.nativeEvent.description}`);
          if (cancel) event.preventDefault();
        }}
        onLoadEnd={(event) => {
          expect(event).toBe(rejected);
          if ('description' in event.nativeEvent) received.push(`end ${event.nativeEvent.description}`);
        }}
        renderError={(_, code, description) => <Text>{`${code} ${description}`}</Text>}
      />
    );
    await act(() => view.getByTestId('rnc-native-webview').props.onLoadingError(rejected));
    expect(received).toEqual([`error ${message}`, `end ${message}`]);
    expect(!!view.queryByText(`-10 ${message}`)).toBe(!cancel);
  });
});

describe('LinuxDoCreditAuthModal WebView navigation and error seam', () => {
  const initialAppState = AppState.currentState;
  const authUrl = 'https://connect.linux.do/oauth2/authorize?client_id=ldc';
  const homeUrl = 'https://credit.linux.do/home';

  beforeEach(() => {
    AppState.currentState = 'active';
    jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    mockShouldStartLoadWithLockIdentifier.mockReset();
    mockReload.mockReset();
  });

  afterEach(() => {
    AppState.currentState = initialAppState;
    jest.restoreAllMocks();
  });

  it('does not let a failed document retry or confirm a replacement for the same forum user', async () => {
    const owner = confirmedSessionSnapshot('linuxdo', 'linuxdo:alice', 4);
    let generation = 0;
    const prepare = jest.fn(async () => undefined).mockRejectedValueOnce(new Error('offline'));
    const finish = jest.fn<Parameters<typeof useLinuxDoCreditAuthController>[0]['finishSurface']>(() => null);
    const client = new QueryClient();
    const hook = await renderHook(() =>
      useLinuxDoCreditAuthController({
        client,
        appActive: true,
        isScreenActive: () => true,
        subscribeNavigation: () => () => {},
        surfaceVisible: true,
        beginSurface: () => ({ ...owner, generation: ++generation, surface: 'linuxdo-credit' }),
        canStartSilent: () => true,
        prepareSurfaceOpen: () => true,
        prepareCookieBarrier: prepare,
        getUserAgent: () => 'test-agent',
        finishSurface: finish,
        showVerification: () => false,
        forumLoginGeneration: undefined,
        notify: jest.fn(),
        readRuntime: () => owner
      })
    );
    await act(async () => hook.result.current.open());
    const failed = hook.result.current.panel;
    expect(failed.error).toContain('准备失败');
    await act(async () => failed.close());
    await act(async () => hook.result.current.open());
    const replacement = hook.result.current.panel.document;
    expect(replacement?.mode).toBe('manual');
    await act(async () => {
      failed.retry();
      await failed.complete();
    });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(hook.result.current.panel.document).toBe(replacement);
    await act(async () => hook.result.current.panel.complete());
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({ generation: 2 }), 'success', expect.anything());
  });

  type NativeWebView = ReturnType<Awaited<ReturnType<typeof render>>['getByTestId']>;
  function requestTopFrame(web: NativeWebView, url: string, lockIdentifier: number) {
    web.props.onShouldStartLoadWithRequest(navigationEvent(url, { isTopFrame: true, lockIdentifier }));
  }
  function loadMainFrame(web: NativeWebView, url: string) {
    emitMainFrameLoadStart(web, url);
    web.props.onLoadingFinish(navigationEvent(url));
  }
  // Android's visited-history callback can fire after an HTTP error, without a new main frame.
  function finishWithHistoryUpdate(web: NativeWebView, url: string) {
    web.props.onLoadingStart(navigationEvent(url, { loading: true }));
    web.props.onLoadingFinish(navigationEvent(url));
  }
  function loadWithHistoryUpdate(web: NativeWebView, url: string) {
    emitMainFrameLoadStart(web, url);
    finishWithHistoryUpdate(web, url);
  }
  async function renderModal() {
    const close = jest.fn<ReturnType<typeof useLinuxDoCreditAuthController>['panel']['close']>(async () => undefined);
    const retry = jest.fn();
    const failSilent = jest.fn();
    const handleMessage = jest.fn();
    const webViewRef = createRef<WebView>();
    function Harness({ generation }: { generation: number }) {
      const panel: ReturnType<typeof useLinuxDoCreditAuthController>['panel'] = {
        close,
        complete: close,
        document: { mode: 'manual', userAgent: 'test-agent' },
        error: '',
        generation,
        preparing: false,
        retry,
        visible: true,
        webViewRef,
        handleMessage,
        failSilent
      };
      return (
        <ReaderStyleProvider value={{ settings: styleSettings, theme }}>
          <LinuxDoCreditAuthModal panel={panel} styles={accountHostStyles} webViewBlockMessage="" />
        </ReaderStyleProvider>
      );
    }
    const view = await render(<Harness generation={1} />);
    const nativeWebView = view.getByTestId('rnc-native-webview');
    return { view, nativeWebView, close, replaceDocument: () => view.rerender(<Harness generation={2} />) };
  }

  it('keeps blocking repeat approvals after the main frame starts and allows the return navigation', async () => {
    const { view, nativeWebView } = await renderModal();
    const approval = 'https://connect.linux.do/oauth2/approve/example';
    await act(() => {
      loadMainFrame(nativeWebView, authUrl);
      requestTopFrame(nativeWebView, approval, 80);
      emitMainFrameLoadStart(nativeWebView, approval);
      requestTopFrame(nativeWebView, approval, 81);
    });
    expect(view.getByText('正在等待授权结果…')).toBeTruthy();
    await act(() => requestTopFrame(nativeWebView, homeUrl, 82));
    expect(mockShouldStartLoadWithLockIdentifier.mock.calls).toEqual([
      [true, 80],
      [false, 81],
      [true, 82]
    ]);
  });

  it('does not send another approval while waiting or reload an invalid Connect request', async () => {
    const { view, nativeWebView, close } = await renderModal();
    const approval = 'https://connect.linux.do/oauth2/approve/example';
    await act(() => {
      loadMainFrame(nativeWebView, authUrl);
      requestTopFrame(nativeWebView, approval, 72);
      requestTopFrame(nativeWebView, approval, 73);
    });
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenNthCalledWith(1, true, 72);
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenNthCalledWith(2, false, 73);
    expect(view.getByText('正在等待授权结果…')).toBeTruthy();
    await act(() => {
      nativeWebView.props.onHttpError(httpErrorEvent(approval, 400, 'Bad request'));
      loadWithHistoryUpdate(nativeWebView, approval);
    });
    expect(view.getByText(/HTTP 400/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('重新连接 LDC'));
    expect(mockReload).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const next = view.getByTestId('rnc-native-webview');
    expect(next).not.toBe(nativeWebView);
    expect(next.props.newSource.uri).toBe(homeUrl);
  });

  it('keeps a failed Connect page open for explicit retry and restores completion after it recovers', async () => {
    const { view, nativeWebView, close } = await renderModal();
    await act(() => {
      loadMainFrame(nativeWebView, homeUrl);
      requestTopFrame(nativeWebView, authUrl, 1);
      nativeWebView.props.onHttpError(httpErrorEvent(authUrl, 500, 'Internal Server Error'));
      loadWithHistoryUpdate(nativeWebView, authUrl);
    });
    expect(view.getByText(/LINUX DO Connect 暂时无法完成授权（HTTP 500）/)).toBeTruthy();
    expect(view.queryByLabelText('完成并刷新')).toBeNull();
    expect(mockReload).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('重试当前页'));
    expect(mockReload).toHaveBeenCalledTimes(1);
    expect(view.getByTestId('rnc-native-webview')).toBe(nativeWebView);
    await act(() => {
      nativeWebView.props.onHttpError(httpErrorEvent(authUrl, 500, 'Internal Server Error'));
      loadWithHistoryUpdate(nativeWebView, authUrl);
    });
    expect(mockReload).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('完成并刷新')).toBeNull();
    await fireEvent.press(view.getByLabelText('重试当前页'));
    await act(() => loadMainFrame(nativeWebView, authUrl));
    expect(mockReload).toHaveBeenCalledTimes(2);
    expect(view.queryByText(/HTTP 500/)).toBeNull();
    expect(view.getByLabelText('完成并刷新')).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
  });

  it('tracks only the visible LDC and authorization page roles and retires the window', async () => {
    const closePage = jest.fn<() => void>();
    const open = jest.spyOn(networkProxy, 'openLinuxDoPage').mockReturnValue(closePage);
    const record = jest.spyOn(networkProxy, 'recordLinuxDoPage').mockImplementation(() => undefined);
    try {
      const { view, nativeWebView } = await renderModal();
      await act(() => {
        loadMainFrame(nativeWebView, 'https://credit.linux.do/home');
        const next = 'https://connect.linux.do/oauth2/authorize?private';
        requestTopFrame(nativeWebView, next, 404);
        loadMainFrame(nativeWebView, next);
      });
      expect(closePage).not.toHaveBeenCalled();
      await view.unmount();
      expect(open.mock.calls).toEqual([[record.mock.calls[0][0], 'credit-page']]);
      expect(closePage).toHaveBeenCalledTimes(1);
      expect(record.mock.calls.map(([, page, action]) => [page, action])).toEqual([
        ['credit-page', 'page-start'],
        ['credit-page', 'page-end'],
        ['connect-page', 'page-nav'],
        ['connect-page', 'page-start'],
        ['connect-page', 'page-end']
      ]);
      expect(new Set(record.mock.calls.map(([id]) => id)).size).toBe(1);
      expect(JSON.stringify(record.mock.calls)).not.toContain('private');
    } finally {
      record.mockRestore();
      open.mockRestore();
    }
  });

  it.each<{
    history: 'subframe' | 'retired main frame' | 'settled main frame';
    error: 'HTTP error' | 'network error';
    next: 'start' | 'finish';
  }>([
    { history: 'subframe', error: 'HTTP error', next: 'start' },
    { history: 'retired main frame', error: 'HTTP error', next: 'finish' },
    { history: 'settled main frame', error: 'HTTP error', next: 'start' },
    { history: 'subframe', error: 'network error', next: 'start' },
    { history: 'retired main frame', error: 'network error', next: 'start' },
    { history: 'settled main frame', error: 'network error', next: 'start' }
  ])('settles a new POST with $history history and $error before $next', async ({ history, error, next }) => {
    const { view, nativeWebView: webView } = await renderModal();
    const target = 'https://connect.linux.do/form';
    const currentUrl = history === 'settled main frame' ? target : 'https://credit.linux.do/home';
    await act(async () => {
      if (history === 'retired main frame') emitMainFrameLoadStart(webView, target);
      loadMainFrame(webView, currentUrl);
      if (history === 'subframe') {
        webView.props.onShouldStartLoadWithRequest(navigationEvent(target, { isTopFrame: false, lockIdentifier: 1 }));
      }
    });

    if (error === 'HTTP error') {
      await act(async () => {
        webView.props.onHttpError(httpErrorEvent(target, 500, 'Failed'));
        if (next === 'start') emitMainFrameLoadStart(webView, target);
        webView.props.onLoadingFinish(navigationEvent(target));
      });
      expect(view.getByText(/LINUX DO Connect 暂时无法完成授权（HTTP 500）/)).toBeTruthy();
    } else {
      const networkError = loadErrorEvent(target, -2, 'net::ERR_NAME_NOT_RESOLVED');
      await act(async () => {
        webView.props.onLoadingError(networkError);
        emitMainFrameLoadStart(webView, target);
      });
      expect(networkError.isDefaultPrevented()).toBe(false);
      expect(view.getByText('LDC 页面加载失败：net::ERR_NAME_NOT_RESOLVED')).toBeTruthy();
    }
  });

  it('ignores late errors and renderer exit from a replaced WebView instance', async () => {
    const { view, replaceDocument, nativeWebView: old } = await renderModal();
    const oldError = old.props.onLoadingError;
    const oldRendererExit = old.props.onRenderProcessGone;
    const home = 'https://credit.linux.do/home';

    await replaceDocument();
    const current = view.getByTestId('rnc-native-webview');
    await act(async () => loadMainFrame(current, home));

    const late = loadErrorEvent(home, -2, 'net::ERR_NAME_NOT_RESOLVED');
    await act(async () => {
      oldError(late);
      oldRendererExit(createSyntheticEvent({ didCrash: false }));
    });
    expect(late.isDefaultPrevented()).toBe(true);
    expect(view.queryByText(/页面加载失败|页面已停止/)).toBeNull();
    expect(view.getByTestId('rnc-native-webview')).toBe(current);
  });

  it.each(['direct', 'android-finish-before-error'] as const)(
    'shows a pre-onLoadStart network error after approving top-level GET auth navigation (%s)',
    async (order) => {
      const { view, nativeWebView } = await renderModal();

      await act(async () => loadWithHistoryUpdate(nativeWebView, homeUrl));
      expect(view.queryByText('正在打开 LDC…')).toBeNull();

      await act(async () => requestTopFrame(nativeWebView, authUrl, 1));
      expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(true, 1);

      const dnsError = loadErrorEvent(authUrl, -2, 'net::ERR_NAME_NOT_RESOLVED');
      await act(async () => {
        if (order === 'android-finish-before-error') {
          nativeWebView.props.onLoadingFinish(navigationEvent(authUrl));
        }
        nativeWebView.props.onLoadingError(dnsError);
      });

      expect(view.getByText('LDC 页面加载失败：net::ERR_NAME_NOT_RESOLVED')).toBeTruthy();
      expect(dnsError.isDefaultPrevented()).toBe(false);
      expect(nativeWebView.parent?.children).toHaveLength(2);

      // Chromium error-page commit may follow onReceivedError with doUpdateVisitedHistory (loading: false).
      await act(async () => {
        nativeWebView.props.onLoadingStart(navigationEvent(authUrl, { loading: false }));
      });
      expect(view.getByText('LDC 页面加载失败：net::ERR_NAME_NOT_RESOLVED')).toBeTruthy();

      await fireEvent.press(view.getByLabelText('刷新页面'));
      expect(mockReload).toHaveBeenCalledTimes(1);
      expect(view.queryByText(/ERR_NAME_NOT_RESOLVED/)).toBeNull();

      const retryError = loadErrorEvent(authUrl, -2, 'net::ERR_CONNECTION_REFUSED');
      await act(async () => {
        nativeWebView.props.onLoadingError(retryError);
      });
      expect(view.getByText('LDC 页面加载失败：net::ERR_CONNECTION_REFUSED')).toBeTruthy();
      expect(retryError.isDefaultPrevented()).toBe(false);
    }
  );

  it.each(['direct', 'android-finish-before-error'] as const)(
    'shows early network and HTTP errors on POST submissions without shouldOverrideUrlLoading (%s)',
    async (order) => {
      const { view, nativeWebView } = await renderModal();
      const postAuthUrl = 'https://connect.linux.do/oauth2/authorize';
      const post404Url = 'https://credit.linux.do/api/v1/oauth/submit';
      const post500Url = 'https://credit.linux.do/oauth/callback';

      await act(async () => loadMainFrame(nativeWebView, homeUrl));
      expect(view.queryByText('正在打开 LDC…')).toBeNull();

      // POST navigation emits onPageStarted (onMainFrameLoadStart) without shouldOverrideUrlLoading.
      const postNetworkError = loadErrorEvent(postAuthUrl, -6, 'net::ERR_CONNECTION_REFUSED');
      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, postAuthUrl);
        if (order === 'android-finish-before-error') {
          nativeWebView.props.onLoadingFinish(navigationEvent(postAuthUrl));
        }
        nativeWebView.props.onLoadingError(postNetworkError);
      });
      expect(view.getByText('LDC 页面加载失败：net::ERR_CONNECTION_REFUSED')).toBeTruthy();
      expect(postNetworkError.isDefaultPrevented()).toBe(false);
      expect(nativeWebView.parent?.children).toHaveLength(2);
      expect(mockShouldStartLoadWithLockIdentifier).not.toHaveBeenCalled();

      // POST returning HTTP 404 followed by doUpdateVisitedHistory (onLoadStart) and onPageFinished.
      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, post404Url);
        nativeWebView.props.onHttpError(httpErrorEvent(post404Url, 404, 'Not Found'));
        finishWithHistoryUpdate(nativeWebView, post404Url);
      });
      expect(view.getByText('LDC 页面加载失败：HTTP 404')).toBeTruthy();

      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, post500Url);
        nativeWebView.props.onHttpError(httpErrorEvent(post500Url, 500, 'Internal Server Error'));
        finishWithHistoryUpdate(nativeWebView, post500Url);
      });
      expect(view.getByText('LDC 页面加载失败：HTTP 500')).toBeTruthy();

      const offlineError = loadErrorEvent(homeUrl, -2, 'net::ERR_INTERNET_DISCONNECTED');
      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, homeUrl);
        if (order === 'android-finish-before-error') {
          nativeWebView.props.onLoadingFinish(navigationEvent(homeUrl));
        }
        nativeWebView.props.onLoadingError(offlineError);
      });
      expect(view.getByText('LDC 页面加载失败：net::ERR_INTERNET_DISCONNECTED')).toBeTruthy();
      expect(offlineError.isDefaultPrevented()).toBe(false);
    }
  );

  it('preserves pre-start HTTP errors across commit-time onMainFrameLoadStart and clears them on a subsequent navigation or refresh', async () => {
    const { view, nativeWebView } = await renderModal();
    const postUrl = 'https://credit.linux.do/oauth/callback';

    // 1. Initial load: onHttpError(500) -> commit-time onMainFrameLoadStart -> onLoadStart -> onLoadEnd.
    await act(async () => {
      nativeWebView.props.onHttpError(httpErrorEvent(homeUrl, 500, 'Internal Server Error'));
      loadWithHistoryUpdate(nativeWebView, homeUrl);
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 500')).toBeTruthy();

    // Subsequent genuine navigation to the same URL (started is now true) clears the previous error.
    await act(async () => loadMainFrame(nativeWebView, homeUrl));
    expect(view.queryByText(/HTTP 500/)).toBeNull();
    expect(view.queryByText(/页面加载失败/)).toBeNull();

    // 2. Refresh reload: onHttpError(502) -> commit-time onMainFrameLoadStart -> onLoadEnd.
    await fireEvent.press(view.getByLabelText('刷新页面'));
    await act(async () => {
      nativeWebView.props.onHttpError(httpErrorEvent(homeUrl, 502, 'Bad Gateway'));
      loadMainFrame(nativeWebView, homeUrl);
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 502')).toBeTruthy();

    // 3. Approved GET navigation (including same-URL re-navigation): onHttpError(403) -> commit-time onMainFrameLoadStart -> onLoadEnd.
    await act(async () => {
      requestTopFrame(nativeWebView, authUrl, 1);
      loadMainFrame(nativeWebView, authUrl);
    });
    expect(view.queryByText(/页面加载失败/)).toBeNull();

    await act(async () => {
      requestTopFrame(nativeWebView, authUrl, 2);
      nativeWebView.props.onHttpError(httpErrorEvent(authUrl, 403, 'Forbidden'));
      loadWithHistoryUpdate(nativeWebView, authUrl);
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 403')).toBeTruthy();

    // 4. POST / redirect without shouldOverrideUrlLoading: pre-start onHttpError(500) -> commit-time onMainFrameLoadStart -> onLoadEnd.
    await act(async () => loadMainFrame(nativeWebView, homeUrl));
    expect(view.queryByText(/页面加载失败/)).toBeNull();

    await act(async () => {
      nativeWebView.props.onHttpError(httpErrorEvent(postUrl, 500, 'Internal Server Error'));
      loadWithHistoryUpdate(nativeWebView, postUrl);
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 500')).toBeTruthy();

    // Pressing refresh clears the error and succeeds on reload.
    await fireEvent.press(view.getByLabelText('刷新页面'));
    expect(view.queryByText(/HTTP 500/)).toBeNull();
    await act(async () => loadMainFrame(nativeWebView, postUrl));
    expect(view.queryByText(/页面加载失败/)).toBeNull();
  });

  it.each(['direct', 'android-finish-before-error'] as const)(
    'surfaces HTTP 500 and network errors when POST -> 302 redirects back to a previously settled /home before a second onMainFrameLoadStart (%s)',
    async (order) => {
      const { view, nativeWebView } = await renderModal();
      const authorizeUrl = 'https://connect.linux.do/oauth2/authorize?client_id=ldc';
      const approveUrl = 'https://connect.linux.do/oauth2/approve';

      // Settle /home, then navigate to connect.linux.do/oauth2/authorize and settle it.
      await act(async () => {
        loadMainFrame(nativeWebView, homeUrl);
        loadMainFrame(nativeWebView, authorizeUrl);
      });
      expect(view.queryByText(/页面加载失败/)).toBeNull();

      // 1. POST /approve -> 302 back to previously settled /home returning HTTP 500 before any second onMainFrameLoadStart(/home).
      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, approveUrl);
        nativeWebView.props.onHttpError(httpErrorEvent(homeUrl, 500, 'Internal Server Error'));
        finishWithHistoryUpdate(nativeWebView, homeUrl);
      });
      expect(view.getByText('LDC 页面加载失败：HTTP 500')).toBeTruthy();

      // 2. POST /approve -> 302 back to previously settled /home failing with ERR_CONNECTION_REFUSED before a second onMainFrameLoadStart(/home).
      const redirectRefusedError = loadErrorEvent(homeUrl, -6, 'net::ERR_CONNECTION_REFUSED');
      await act(async () => {
        emitMainFrameLoadStart(nativeWebView, approveUrl);
        if (order === 'android-finish-before-error') {
          nativeWebView.props.onLoadingFinish(navigationEvent(homeUrl));
        }
        nativeWebView.props.onLoadingError(redirectRefusedError);
      });
      expect(redirectRefusedError.isDefaultPrevented()).toBe(false);
      expect(nativeWebView.parent?.children).toHaveLength(2);
      expect(view.getByText('LDC 页面加载失败：net::ERR_CONNECTION_REFUSED')).toBeTruthy();
    }
  );

  it('shows pre-onLoadStart HTTP 403 and 500 on approved non-home navigation while keeping homepage 403 suppressed', async () => {
    const { view, nativeWebView } = await renderModal();
    const callbackUrl = 'https://credit.linux.do/oauth/callback?code=abc';

    await act(async () => loadWithHistoryUpdate(nativeWebView, homeUrl));

    await act(async () => {
      requestTopFrame(nativeWebView, authUrl, 1);
      nativeWebView.props.onHttpError(httpErrorEvent(authUrl, 403, 'Forbidden'));
      finishWithHistoryUpdate(nativeWebView, authUrl);
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 403')).toBeTruthy();

    await act(async () => {
      requestTopFrame(nativeWebView, callbackUrl, 2);
      nativeWebView.props.onHttpError(httpErrorEvent(callbackUrl, 500, 'Internal Server Error'));
      nativeWebView.props.onLoadingFinish(navigationEvent(callbackUrl));
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 500')).toBeTruthy();

    await act(async () => {
      requestTopFrame(nativeWebView, homeUrl, 3);
      emitMainFrameLoadStart(nativeWebView, homeUrl);
      nativeWebView.props.onHttpError(httpErrorEvent(homeUrl, 403, 'Forbidden'));
      finishWithHistoryUpdate(nativeWebView, homeUrl);
    });
    expect(view.queryByText(/HTTP 403/)).toBeNull();
    expect(view.queryByText(/页面加载失败/)).toBeNull();
  });

  it('keeps sub-resource errors, sub-frame requests, disallowed hosts, superseded navigations, and refreshed pending URLs isolated', async () => {
    const { view, nativeWebView } = await renderModal();
    const iframeUrl = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile';
    const subResourceUrl = 'https://credit.linux.do/assets/turnstile.js';
    const blockedUrl = 'https://evil.example/oauth';
    const authUrl1 = 'https://connect.linux.do/oauth2/authorize?client_id=old';
    const authUrl2 = 'https://linux.do/session/sso?return_path=ldc';

    await act(async () => {
      loadWithHistoryUpdate(nativeWebView, homeUrl);
      nativeWebView.props.onShouldStartLoadWithRequest(
        navigationEvent(iframeUrl, { isTopFrame: false, lockIdentifier: 1 })
      );
      requestTopFrame(nativeWebView, blockedUrl, 2);
    });
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenNthCalledWith(1, true, 1);
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenNthCalledWith(2, false, 2);

    // Sub-resource SSL failure does not disturb the active document.
    await act(async () => {
      nativeWebView.props.onLoadingSubResourceError(
        loadErrorEvent(subResourceUrl, -11, 'SSL error: The certificate authority is not trusted')
      );
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);
    expect(view.queryByText(/页面加载失败/)).toBeNull();

    const iframeError = loadErrorEvent(iframeUrl, -2, 'net::ERR_BLOCKED_BY_CLIENT');
    await act(async () => {
      nativeWebView.props.onLoadingSubResourceError(iframeError);
      nativeWebView.props.onHttpError(httpErrorEvent(iframeUrl, 500, 'Internal Server Error'));
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);
    expect(view.queryByText(/ERR_BLOCKED_BY_CLIENT/)).toBeNull();
    expect(view.queryByText(/HTTP 500/)).toBeNull();

    const blockedError = loadErrorEvent(blockedUrl, -1, 'net::ERR_FAILED');
    await act(async () => {
      nativeWebView.props.onLoadingError(blockedError);
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);
    expect(blockedError.isDefaultPrevented()).toBe(true);
    expect(view.queryByText(/ERR_FAILED/)).toBeNull();

    await act(async () => {
      requestTopFrame(nativeWebView, authUrl1, 3);
      requestTopFrame(nativeWebView, authUrl2, 4);
    });
    const supersededError = loadErrorEvent(authUrl1, -3, 'net::ERR_ABORTED');
    await act(async () => {
      nativeWebView.props.onLoadingError(supersededError);
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);
    expect(supersededError.isDefaultPrevented()).toBe(true);
    expect(view.queryByText(/ERR_ABORTED/)).toBeNull();

    await fireEvent.press(view.getByLabelText('刷新页面'));
    await act(async () => loadWithHistoryUpdate(nativeWebView, homeUrl));
    const abandonedError = loadErrorEvent(authUrl2, -3, 'net::ERR_ABORTED');
    await act(async () => {
      nativeWebView.props.onLoadingError(abandonedError);
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);
    expect(abandonedError.isDefaultPrevented()).toBe(true);
    expect(view.queryByText(/ERR_ABORTED/)).toBeNull();
  });

  async function withTimedModal(run: (modal: Awaited<ReturnType<typeof renderModal>>) => Promise<void>) {
    jest.useFakeTimers();
    let modal: Awaited<ReturnType<typeof renderModal>> | undefined;
    try {
      modal = await renderModal();
      const { nativeWebView } = modal;
      await act(async () => emitMainFrameLoadStart(nativeWebView, homeUrl));
      await run(modal);
    } finally {
      if (modal) await modal.view.unmount();
      jest.useRealTimers();
    }
  }

  it('gives the next LDC document a fresh deadline when it starts before completion is rendered', async () => {
    await withTimedModal(async ({ view, nativeWebView: current }) => {
      const nextUrl = 'https://linux.do/latest';
      await act(async () => {
        jest.advanceTimersByTime(11_999);
        current.props.onLoadingFinish(navigationEvent(homeUrl));
        emitMainFrameLoadStart(current, nextUrl);
        jest.advanceTimersByTime(1);
      });
      expect(view.queryByText(/页面打开超时/)).toBeNull();
      expect(view.getByText('正在打开 LDC…')).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(11_999));
      expect(view.getByText(/页面打开超时/)).toBeTruthy();
      expect(view.queryByTestId('rnc-native-webview')).toBeNull();
    });
  });

  it('retains native error handling when same-URL ownership cannot be proven retired or when isTopFrame is unknown', async () => {
    const { view, nativeWebView } = await renderModal();
    const legacyUrl = 'https://linux.do/session/sso?legacy=1';

    // 1. A -> B -> A: authUrl is in retired history AND is currently active -> error is ambiguous, do NOT preventDefault.
    await act(async () => {
      loadMainFrame(nativeWebView, authUrl);
      loadMainFrame(nativeWebView, homeUrl);
      loadMainFrame(nativeWebView, authUrl);
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);

    const ambiguousSameUrlError = loadErrorEvent(authUrl, -2, 'net::ERR_CONNECTION_ABORTED');
    await act(async () => {
      nativeWebView.props.onLoadingError(ambiguousSameUrlError);
    });
    expect(ambiguousSameUrlError.isDefaultPrevented()).toBe(false);
    expect(nativeWebView.parent?.children).toHaveLength(2);
    expect(view.getByText('LDC 页面加载失败：net::ERR_CONNECTION_ABORTED')).toBeTruthy();

    // 2. Same-URL subframe while main frame is homeUrl -> cannot prove error is subframe, retain native handling.
    await fireEvent.press(view.getByLabelText('刷新页面'));
    await act(async () => {
      loadWithHistoryUpdate(nativeWebView, homeUrl);
      nativeWebView.props.onShouldStartLoadWithRequest(
        navigationEvent(homeUrl, { isTopFrame: false, lockIdentifier: 5 })
      );
    });
    expect(nativeWebView.parent?.children).toHaveLength(1);

    const sameUrlSubframeAmbiguousError = loadErrorEvent(homeUrl, -1, 'net::ERR_FAILED');
    await act(async () => {
      nativeWebView.props.onLoadingError(sameUrlSubframeAmbiguousError);
    });
    expect(sameUrlSubframeAmbiguousError.isDefaultPrevented()).toBe(false);
    expect(nativeWebView.parent?.children).toHaveLength(2);
    expect(view.getByText('LDC 页面加载失败：net::ERR_FAILED')).toBeTruthy();

    // 3. Legacy shouldOverrideUrlLoading with unknown isTopFrame (undefined) must not retire an existing pending main-frame request,
    //    and an unretired error for that URL retains native error handling rather than suppressing it.
    await fireEvent.press(view.getByLabelText('刷新页面'));
    await act(async () => {
      loadWithHistoryUpdate(nativeWebView, homeUrl);
      requestTopFrame(nativeWebView, authUrl, 6);
      nativeWebView.props.onShouldStartLoadWithRequest(navigationEvent(legacyUrl, { lockIdentifier: 7 }));
    });
    // authUrl is still pending (not retired by unknown-frame legacyUrl), so its HTTP 403 still reports.
    await act(async () => {
      nativeWebView.props.onHttpError(httpErrorEvent(authUrl, 403, 'Forbidden'));
      nativeWebView.props.onLoadingFinish(navigationEvent(authUrl));
    });
    expect(view.getByText('LDC 页面加载失败：HTTP 403')).toBeTruthy();

    const legacyError = loadErrorEvent(legacyUrl, -2, 'net::ERR_NAME_NOT_RESOLVED');
    await act(async () => {
      nativeWebView.props.onLoadingError(legacyError);
    });
    expect(legacyError.isDefaultPrevented()).toBe(false);
    expect(view.getByText('LDC 页面加载失败：net::ERR_NAME_NOT_RESOLVED')).toBeTruthy();
  });
});
