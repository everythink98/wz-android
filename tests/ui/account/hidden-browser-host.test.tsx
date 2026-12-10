import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render } from '@testing-library/react-native';
import React, { createRef } from 'react';
import type { WebView } from 'react-native-webview';
import { HiddenBrowserHost } from '@/features/account/HiddenBrowserHost';
import { NODESEEK_BROWSER_FETCH_SCRIPT } from '@/features/account/useHiddenBrowserFetchController';

const mockInjectJavaScript = jest.fn();
let mockWebViewProps: Record<string, any> = {};
const mockWebViewPropsByUrl = new Map<string, Record<string, any>>();

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const Native = require('react-native') as typeof import('react-native');
  return {
    WebView: ReactModule.forwardRef(function MockWebView(props: Record<string, any>, ref) {
      mockWebViewProps = props;
      mockWebViewPropsByUrl.set(props.source.uri, props);
      const handle = ReactModule.useMemo(
        () => ({ injectJavaScript: mockInjectJavaScript, stopLoading: jest.fn() }),
        []
      );
      ReactModule.useImperativeHandle(ref, () => handle, [handle]);
      return ReactModule.createElement(Native.View);
    })
  };
});

const ignoreAccountHomeLoad = () => {};

describe('HiddenBrowserHost linux.do transport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWebViewPropsByUrl.clear();
  });

  it.each(['account', 'account-overview'] as const)(
    'starts the %s document window only after the requested NodeSeek homepage loads successfully',
    async (owner) => {
      const url = 'https://www.nodeseek.com/';
      const loaded = jest.fn();
      const props: React.ComponentProps<typeof HiddenBrowserHost> = {
        blockedMessage: '',
        failLinuxDoBrowserFetchById: jest.fn(),
        failNodeSeekBrowserFetchById: jest.fn(),
        handleLinuxDoBrowserFetchMessage: jest.fn(),
        handleNodeSeekBrowserFetchMessage: jest.fn(),
        linuxDoBrowserWebViewRef: createRef<WebView>(),
        nodeSeekBrowserWebViewRef: createRef<WebView>(),
        onLinuxDoHttpErrorStatus: jest.fn(),
        onNodeSeekHttpErrorStatus: jest.fn(),
        onNodeSeekAccountHomeLoaded: loaded,
        state: {
          linuxDo: { request: null, userAgent: '' },
          nodeSeek: { request: { id: 7, url, owner }, userAgent: '' }
        },
        styles: {} as never
      };
      const screen = await render(<HiddenBrowserHost {...props} />);
      const page = mockWebViewPropsByUrl.get(url)!;
      page.onMainFrameLoadStart({ nativeEvent: { url } });
      page.onLoad(undefined);
      page.onLoad({ nativeEvent: { url: 'not-a-url' } });
      page.onLoad({ nativeEvent: { url: 'https://outside.invalid/' } });
      page.onLoad({ nativeEvent: { url: url + 'setting' } });
      expect(loaded).not.toHaveBeenCalled();
      page.onLoad({ nativeEvent: { url } });
      expect(loaded.mock.calls).toEqual([[7]]);
      props.state.nodeSeek.request = { id: 8, url, owner: 'feed' };
      await screen.rerender(<HiddenBrowserHost {...props} />);
      mockWebViewPropsByUrl.get(url)!.onLoad({ nativeEvent: { url } });
      expect(loaded).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['nodeSeek', 'linuxDo'] as const)(
    'does not inject a retired %s load-end into the next renderer',
    async (site) => {
      const url = site === 'nodeSeek' ? 'https://www.nodeseek.com/post-1-1' : 'https://linux.do/latest.json';
      const props: React.ComponentProps<typeof HiddenBrowserHost> = {
        blockedMessage: '',
        failLinuxDoBrowserFetchById: jest.fn(),
        failNodeSeekBrowserFetchById: jest.fn(),
        handleLinuxDoBrowserFetchMessage: jest.fn(),
        handleNodeSeekBrowserFetchMessage: jest.fn(),
        linuxDoBrowserWebViewRef: createRef<WebView>(),
        nodeSeekBrowserWebViewRef: createRef<WebView>(),
        onLinuxDoHttpErrorStatus: jest.fn(),
        onNodeSeekHttpErrorStatus: jest.fn(),
        onNodeSeekAccountHomeLoaded: ignoreAccountHomeLoad,
        state: {
          linuxDo: { request: null, userAgent: '' },
          nodeSeek: { request: null, userAgent: '' }
        },
        styles: {} as never
      };
      props.state[site].request = { id: 1, url };
      const view = await render(<HiddenBrowserHost {...props} />);
      const retiredLoadEnd = mockWebViewPropsByUrl.get(url)?.onLoadEnd;
      props.state = { ...props.state, [site]: { request: { id: 2, url }, userAgent: '' } };
      await view.rerender(<HiddenBrowserHost {...props} />);

      await act(async () => retiredLoadEnd());

      expect(mockInjectJavaScript).not.toHaveBeenCalled();
      mockWebViewPropsByUrl.get(url)?.onLoadEnd();
      expect(mockInjectJavaScript).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['nodeSeek', 'linuxDo'] as const)(
    'does not remount the next %s renderer for a retired process callback',
    async (site) => {
      const url = site === 'nodeSeek' ? 'https://www.nodeseek.com/post-1-1' : 'https://linux.do/latest.json';
      const props: React.ComponentProps<typeof HiddenBrowserHost> = {
        blockedMessage: '',
        failLinuxDoBrowserFetchById: jest.fn(),
        failNodeSeekBrowserFetchById: jest.fn(),
        handleLinuxDoBrowserFetchMessage: jest.fn(),
        handleNodeSeekBrowserFetchMessage: jest.fn(),
        linuxDoBrowserWebViewRef: createRef<WebView>(),
        nodeSeekBrowserWebViewRef: createRef<WebView>(),
        onLinuxDoHttpErrorStatus: jest.fn(),
        onNodeSeekHttpErrorStatus: jest.fn(),
        onNodeSeekAccountHomeLoaded: ignoreAccountHomeLoad,
        state: {
          linuxDo: { request: null, userAgent: '' },
          nodeSeek: { request: null, userAgent: '' }
        },
        styles: {} as never
      };
      props.state[site].request = { id: 1, url };
      const view = await render(<HiddenBrowserHost {...props} />);
      const retiredProcessGone = mockWebViewPropsByUrl.get(url)?.onRenderProcessGone;
      props.state = { ...props.state, [site]: { request: { id: 2, url }, userAgent: '' } };
      await view.rerender(<HiddenBrowserHost {...props} />);
      const rendererRef = site === 'nodeSeek' ? props.nodeSeekBrowserWebViewRef : props.linuxDoBrowserWebViewRef;
      const renderer = rendererRef.current;
      expect(renderer).not.toBeNull();

      await act(async () => retiredProcessGone());

      expect(rendererRef.current).toBe(renderer);
    }
  );

  it('keeps shared site WebViews cookie-clean and unmounted while blocked', async () => {
    const failLinuxDoBrowserFetchById = jest.fn();
    const failNodeSeekBrowserFetchById = jest.fn();
    const props: React.ComponentProps<typeof HiddenBrowserHost> = {
      blockedMessage: '',
      failLinuxDoBrowserFetchById,
      failNodeSeekBrowserFetchById,
      handleLinuxDoBrowserFetchMessage: jest.fn(),
      handleNodeSeekBrowserFetchMessage: jest.fn(),
      linuxDoBrowserWebViewRef: createRef<WebView>(),
      nodeSeekBrowserWebViewRef: createRef<WebView>(),
      onLinuxDoHttpErrorStatus: jest.fn(),
      onNodeSeekHttpErrorStatus: jest.fn(),
      onNodeSeekAccountHomeLoaded: ignoreAccountHomeLoad,
      state: {
        linuxDo: { request: { id: 2, url: 'https://linux.do/latest.json' }, userAgent: 'LinuxDo Agent' },
        nodeSeek: { request: { id: 1, url: 'https://www.nodeseek.com/post-1-1' }, userAgent: 'NodeSeek Agent' }
      },
      styles: {} as never
    };
    const view = await render(<HiddenBrowserHost {...props} />);

    expect(mockWebViewPropsByUrl.get('https://www.nodeseek.com/post-1-1')?.source).toEqual({
      uri: 'https://www.nodeseek.com/post-1-1'
    });
    expect(mockWebViewPropsByUrl.get('https://linux.do/latest.json')?.source).toEqual({
      uri: 'https://linux.do/latest.json'
    });

    mockWebViewPropsByUrl.clear();
    await view.rerender(<HiddenBrowserHost {...props} blockedMessage="代理状态切换中" />);
    expect(failNodeSeekBrowserFetchById).toHaveBeenCalledWith(1, '代理状态切换中');
    expect(failLinuxDoBrowserFetchById).toHaveBeenCalledWith(2, '代理状态切换中');
    expect(mockWebViewPropsByUrl).toHaveProperty('size', 0);
  });

  it.each(['account', 'topic', undefined] as const)(
    'starts the full NodeSeek %s polling script before load end and retains the load-end fallback',
    async (owner) => {
      const url = 'https://www.nodeseek.com/';
      await render(
        <HiddenBrowserHost
          blockedMessage=""
          failLinuxDoBrowserFetchById={jest.fn()}
          failNodeSeekBrowserFetchById={jest.fn()}
          handleLinuxDoBrowserFetchMessage={jest.fn()}
          handleNodeSeekBrowserFetchMessage={jest.fn()}
          linuxDoBrowserWebViewRef={createRef<WebView>()}
          nodeSeekBrowserWebViewRef={createRef<WebView>()}
          onLinuxDoHttpErrorStatus={jest.fn()}
          onNodeSeekHttpErrorStatus={jest.fn()}
          onNodeSeekAccountHomeLoaded={ignoreAccountHomeLoad}
          state={{
            linuxDo: { request: null, userAgent: 'LinuxDo Agent' },
            nodeSeek: {
              request: { id: 3, url, owner },
              userAgent: 'NodeSeek Agent'
            }
          }}
          styles={{} as never}
        />
      );

      const script = NODESEEK_BROWSER_FETCH_SCRIPT.replace('__NODESEEK_BROWSER_FETCH_ID__', '3').replace(
        '__NODESEEK_BROWSER_FETCH_OWNER__',
        JSON.stringify(owner ?? null)
      );
      expect(mockWebViewPropsByUrl.get(url)?.injectedJavaScriptBeforeContentLoaded).toBe(script);
      expect(mockInjectJavaScript).not.toHaveBeenCalled();
      mockWebViewPropsByUrl.get(url)?.onLoadEnd();

      expect(mockInjectJavaScript).toHaveBeenCalledTimes(1);
      expect(mockInjectJavaScript).toHaveBeenCalledWith(script);
    }
  );

  it('inspects a main-document 429 instead of failing before DOM classification', async () => {
    const failLinuxDoBrowserFetchById = jest.fn();
    const onLinuxDoHttpErrorStatus = jest.fn();
    const linuxDoBrowserWebViewRef = createRef<WebView>();
    await render(
      <HiddenBrowserHost
        blockedMessage=""
        failLinuxDoBrowserFetchById={failLinuxDoBrowserFetchById}
        failNodeSeekBrowserFetchById={jest.fn()}
        handleLinuxDoBrowserFetchMessage={jest.fn()}
        handleNodeSeekBrowserFetchMessage={jest.fn()}
        linuxDoBrowserWebViewRef={linuxDoBrowserWebViewRef}
        nodeSeekBrowserWebViewRef={createRef<WebView>()}
        onLinuxDoHttpErrorStatus={onLinuxDoHttpErrorStatus}
        onNodeSeekHttpErrorStatus={jest.fn()}
        onNodeSeekAccountHomeLoaded={ignoreAccountHomeLoad}
        state={{
          linuxDo: {
            request: { id: 7, url: 'https://linux.do/latest.json' },
            userAgent: 'LinuxDo Agent'
          },
          nodeSeek: { request: null, userAgent: 'NodeSeek Agent' }
        }}
        styles={{} as never}
      />
    );

    mockWebViewProps.onHttpError({
      nativeEvent: { statusCode: 429, url: mockWebViewProps.source.uri }
    });
    mockWebViewProps.onLoadEnd();

    expect(onLinuxDoHttpErrorStatus).toHaveBeenCalledWith(7, { url: mockWebViewProps.source.uri, statusCode: 429 });
    expect(failLinuxDoBrowserFetchById).not.toHaveBeenCalled();
    expect(mockInjectJavaScript).toHaveBeenCalledWith(expect.stringContaining('linuxdo-browser-fetch'));
  });

  it('preserves an early HTTP error through history and the first main-frame event, then clears it on a new document', async () => {
    const onLinuxDoHttpErrorStatus = jest.fn();
    await render(
      <HiddenBrowserHost
        blockedMessage=""
        failLinuxDoBrowserFetchById={jest.fn()}
        failNodeSeekBrowserFetchById={jest.fn()}
        handleLinuxDoBrowserFetchMessage={jest.fn()}
        handleNodeSeekBrowserFetchMessage={jest.fn()}
        linuxDoBrowserWebViewRef={createRef<WebView>()}
        nodeSeekBrowserWebViewRef={createRef<WebView>()}
        onLinuxDoHttpErrorStatus={onLinuxDoHttpErrorStatus}
        onNodeSeekHttpErrorStatus={jest.fn()}
        onNodeSeekAccountHomeLoaded={ignoreAccountHomeLoad}
        state={{
          linuxDo: {
            request: { id: 8, url: 'https://linux.do/latest.json' },
            userAgent: 'LinuxDo Agent'
          },
          nodeSeek: { request: null, userAgent: 'NodeSeek Agent' }
        }}
        styles={{} as never}
      />
    );

    mockWebViewProps.onHttpError({
      nativeEvent: { statusCode: 429, url: mockWebViewProps.source.uri }
    });
    mockWebViewProps.onLoadStart?.({ nativeEvent: { url: mockWebViewProps.source.uri, loading: false } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([[8, { url: mockWebViewProps.source.uri, statusCode: 429 }]]);

    mockWebViewProps.onMainFrameLoadStart({ nativeEvent: { url: mockWebViewProps.source.uri } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([[8, { url: mockWebViewProps.source.uri, statusCode: 429 }]]);

    mockWebViewProps.onMainFrameLoadStart({ nativeEvent: { url: mockWebViewProps.source.uri } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([
      [8, { url: mockWebViewProps.source.uri, statusCode: 429 }],
      [8, undefined]
    ]);
  });

  it('keeps the unrelated hidden-browser request running when the other renderer exits', async () => {
    const failLinuxDoBrowserFetchById = jest.fn();
    const failNodeSeekBrowserFetchById = jest.fn();
    const linuxDoBrowserWebViewRef = createRef<WebView>();
    await render(
      <HiddenBrowserHost
        blockedMessage=""
        failLinuxDoBrowserFetchById={failLinuxDoBrowserFetchById}
        failNodeSeekBrowserFetchById={failNodeSeekBrowserFetchById}
        handleLinuxDoBrowserFetchMessage={jest.fn()}
        handleNodeSeekBrowserFetchMessage={jest.fn()}
        linuxDoBrowserWebViewRef={linuxDoBrowserWebViewRef}
        nodeSeekBrowserWebViewRef={createRef<WebView>()}
        onLinuxDoHttpErrorStatus={jest.fn()}
        onNodeSeekHttpErrorStatus={jest.fn()}
        onNodeSeekAccountHomeLoaded={ignoreAccountHomeLoad}
        state={{
          linuxDo: {
            request: { id: 12, url: 'https://linux.do/latest.json' },
            userAgent: 'LinuxDo Agent'
          },
          nodeSeek: {
            request: { id: 11, url: 'https://www.nodeseek.com/post-11-1' },
            userAgent: 'NodeSeek Agent'
          }
        }}
        styles={{} as never}
      />
    );
    const nodeSeekProps = mockWebViewPropsByUrl.get('https://www.nodeseek.com/post-11-1');
    const linuxDoRenderer = linuxDoBrowserWebViewRef.current;

    await act(async () => {
      nodeSeekProps?.onRenderProcessGone();
    });

    expect(failNodeSeekBrowserFetchById).toHaveBeenCalledWith(11, 'NodeSeek 页面读取进程已停止', {
      skipStopLoading: true
    });
    expect(failLinuxDoBrowserFetchById).not.toHaveBeenCalled();
    expect(linuxDoBrowserWebViewRef.current).toBe(linuxDoRenderer);
  });
});
