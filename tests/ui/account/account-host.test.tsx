import { ManagedWebViewSession } from '@/ui/AppWebView';
import { jest } from '@jest/globals';
import { act, render } from '@testing-library/react-native';
import { createRef, type ComponentProps } from 'react';
import { StyleSheet } from 'react-native';
import type { WebView, WebViewProps } from 'react-native-webview';
import { createAccountSessionSnapshot, createAccountSessionViewModel } from '@/domain/session/siteSessionState';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';

let nodeImageWebViewProps: Partial<WebViewProps> = {};
let nodeImageWebViewMounts = 0;
let nodeImageModalProps: Record<string, unknown> = {};

jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    forwardProps: false,
    handle: false,
    onMount: () => {
      nodeImageWebViewMounts += 1;
    },
    onRender: (props: Partial<WebViewProps>) => {
      nodeImageWebViewProps = props;
    },
    testID: 'nodeimage-webview'
  })
);
jest.mock('@/ui/navigation/LoginWebViewModal', () => {
  const React = require('react');
  const ReactNative = require('react-native');
  return {
    LoginWebViewModal: (props: { children: unknown; visible: boolean }) => {
      nodeImageModalProps = props;
      return props.visible ? React.createElement(ReactNative.View, null, props.children) : null;
    }
  };
});

import { NodeImageAuthModal } from '@/features/account/components/NodeImageAuthModal';
import { NodeSeekLoginHost } from '@/features/account/components/NodeSeekLoginHost';

function nodeSeekLoginProps() {
  const injectJavaScript = jest.fn();
  const props = {
    checking: false,
    credentialAttempt: 0,
    credentialFillPending: false,
    credentialSaved: true,
    loginFormMode: false,
    loading: false,
    visible: true,
    webViewBlockMessage: '',
    webViewRef: { current: { injectJavaScript } as unknown as WebView },
    session: createAccountSessionViewModel(createAccountSessionSnapshot('nodeseek')),
    styles: createAccountHostStyles(
      createTheme({ theme: 'light' }),
      resolveReaderStyleSettings(createEmptyReaderData().settings)
    ),
    onCheck: jest.fn(),
    onClear: jest.fn(),
    onClose: jest.fn(),
    onLoginFormMessage: jest.fn(() => false),
    onNavigation: jest.fn(() => true),
    onRequestCredentialFill: jest.fn(),
    onSetLoading: jest.fn(),
    onWebViewState: jest.fn()
  } satisfies ComponentProps<typeof NodeSeekLoginHost>;
  return { props, injectJavaScript };
}

it('uses the same forum transport for the NodeSeek recovery page and the original login form', async () => {
  const { props } = nodeSeekLoginProps();
  const view = await render(
    <ManagedWebViewSession.Provider value={true}>
      <NodeSeekLoginHost {...props} />
    </ManagedWebViewSession.Provider>
  );
  expect(nodeImageWebViewProps.androidAppRequestOrigin).toBe('https://www.nodeseek.com');
  expect(nodeImageWebViewProps.androidAppRequestMode).toBe('document');
  await view.rerender(
    <ManagedWebViewSession.Provider value={true}>
      <NodeSeekLoginHost {...props} loginFormMode />
    </ManagedWebViewSession.Provider>
  );
  expect(nodeImageWebViewProps.androidAppRequestOrigin).toBe('https://www.nodeseek.com');
  await view.rerender(
    <ManagedWebViewSession.Provider value={false}>
      <NodeSeekLoginHost {...props} loginFormMode />
    </ManagedWebViewSession.Provider>
  );
  expect(nodeImageWebViewProps.androidAppRequestOrigin).toBeUndefined();
  expect(nodeImageWebViewProps.androidAppRequestMode).toBeUndefined();
});

it('probes a NodeSeek login form already loaded before fill mode changes', async () => {
  const { props, injectJavaScript } = nodeSeekLoginProps();
  const view = await render(<NodeSeekLoginHost {...props} />);
  const loadEnd = nodeImageWebViewProps.onLoadEnd as (event: { nativeEvent: { url: string } }) => void;
  await act(() => loadEnd({ nativeEvent: { url: 'https://www.nodeseek.com/signIn.html' } }));
  const fill = <NodeSeekLoginHost {...props} credentialAttempt={1} loginFormMode />;
  await view.rerender(fill);
  expect(injectJavaScript).toHaveBeenCalledTimes(1);
  await view.rerender(<NodeSeekLoginHost {...props} credentialAttempt={1} loginFormMode />);
  expect(injectJavaScript).toHaveBeenCalledTimes(1);
});

describe('NodeImage authorization boundary', () => {
  function modalProps() {
    return {
      panel: {
        close: jest.fn(),
        document: {
          injectedJavaScript: 'session-script',
          key: '1:nodeimage-session',
          url: 'https://www.nodeimage.com/'
        },
        error: '',
        fail: jest.fn(),
        handleMessage: jest.fn(),
        loading: false,
        setLoading: jest.fn(),
        visible: true,
        webViewRef: createRef<WebView>()
      },
      onNavigation: jest.fn(() => false),
      styles: createAccountHostStyles(
        createTheme({ theme: 'light' }),
        resolveReaderStyleSettings(createEmptyReaderData().settings)
      ),
      webViewBlockMessage: ''
    } satisfies ComponentProps<typeof NodeImageAuthModal>;
  }

  beforeEach(() => {
    nodeImageWebViewMounts = 0;
    nodeImageWebViewProps = {};
    nodeImageModalProps = {};
  });

  it('mounts one authorization script and removes it while WebViews are blocked', async () => {
    const baseProps = modalProps();
    const view = await render(<NodeImageAuthModal {...baseProps} />);

    expect(nodeImageWebViewProps.source).toEqual({ uri: 'https://www.nodeimage.com/' });
    expect(StyleSheet.flatten(nodeImageWebViewProps.style)).toMatchObject({
      flex: 1,
      backgroundColor: createTheme({ theme: 'light' }).surface
    });
    expect(nodeImageWebViewProps.injectedJavaScript).toBe('session-script');
    expect(view.getByTestId('nodeimage-auth-touch-shield', { includeHiddenElements: true })).toBeTruthy();
    expect(nodeImageModalProps.actions).toBeUndefined();
    expect(nodeImageWebViewMounts).toBe(1);
    const historyChange = nodeImageWebViewProps.onLoadStart as
      ((event: { nativeEvent: { url: string; loading: boolean } }) => void) | undefined;
    await act(() => historyChange?.({ nativeEvent: { url: 'https://www.nodeimage.com/#done', loading: false } }));
    expect(baseProps.panel.setLoading).not.toHaveBeenCalled();

    await view.rerender(
      <NodeImageAuthModal
        {...baseProps}
        panel={{
          ...baseProps.panel,
          document: {
            injectedJavaScript: 'connect-script',
            key: '1:nodeseek-cauth',
            url: 'https://www.nodeseek.com/connect?target=NodeImage'
          }
        }}
      />
    );

    expect(nodeImageWebViewProps.source).toEqual({
      uri: 'https://www.nodeseek.com/connect?target=NodeImage'
    });
    expect(nodeImageWebViewProps.injectedJavaScript).toBe('connect-script');
    expect(nodeImageWebViewMounts).toBe(2);

    await view.rerender(
      <NodeImageAuthModal
        {...baseProps}
        panel={{
          ...baseProps.panel,
          document: {
            injectedJavaScript: 'verify-script',
            key: '1:nodeimage-verify',
            url: 'https://www.nodeimage.com/'
          }
        }}
      />
    );

    expect(nodeImageWebViewProps.source).toEqual({ uri: 'https://www.nodeimage.com/' });
    expect(nodeImageWebViewProps.injectedJavaScript).toBe('verify-script');
    expect(nodeImageWebViewMounts).toBe(3);
    expect(nodeImageModalProps.refreshAction).toBeUndefined();
    expect(nodeImageModalProps.actions).toBeUndefined();

    const mountsBeforeProxyBlock = nodeImageWebViewMounts;
    await view.rerender(<NodeImageAuthModal {...baseProps} webViewBlockMessage="代理状态切换中" />);
    expect(nodeImageModalProps.error).toBe('代理状态切换中');
    expect(view.queryByTestId('nodeimage-webview', { includeHiddenElements: true })).toBeNull();
    expect(nodeImageWebViewMounts).toBe(mountsBeforeProxyBlock);
  });

  it('does not invoke failure callback on onMainFrameLoadStart and forwards real load/renderer errors (#9)', async () => {
    const props = modalProps();
    const { fail: failNodeImageAuth, setLoading: setLoadingNodeImageAuthPage } = props.panel;
    await render(<NodeImageAuthModal {...props} />);

    const onMainFrameLoadStart = nodeImageWebViewProps.onMainFrameLoadStart as (event: {
      nativeEvent: { url: string; loading: boolean };
    }) => void;
    const onError = nodeImageWebViewProps.onError as (event: {
      nativeEvent: { url?: string; description?: string };
    }) => void;
    const onRenderProcessGone = nodeImageWebViewProps.onRenderProcessGone as () => void;

    await act(() => onMainFrameLoadStart({ nativeEvent: { url: 'https://www.nodeimage.com/', loading: true } }));
    expect(setLoadingNodeImageAuthPage).toHaveBeenCalledWith(true);
    expect(failNodeImageAuth).not.toHaveBeenCalled();

    await act(() => onError({ nativeEvent: { url: 'https://www.nodeimage.com/', description: 'net::ERR_TIMED_OUT' } }));
    expect(failNodeImageAuth).toHaveBeenCalledWith('NodeImage 页面加载失败：net::ERR_TIMED_OUT');

    await act(() => onRenderProcessGone());
    expect(failNodeImageAuth).toHaveBeenCalledWith('NodeImage 授权页面已停止，请关闭后重试。');
  });
});
