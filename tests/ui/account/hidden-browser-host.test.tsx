import { ManagedWebViewSession } from '@/ui/AppWebView';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render } from '@testing-library/react-native';
import React, { createRef } from 'react';
import type { WebView } from 'react-native-webview';
import { HiddenBrowserHost } from '@/features/account/HiddenBrowserHost';
import { nodeSeekBrowserDocument } from '@/sources/browserDocuments';

const mockInjectJavaScript = jest.fn();
const mockWebViewRender = jest.fn<(url: string) => void>();
const mockWebViewPropsByUrl = new Map<string, Record<string, any>>();

jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    forwardProps: false,
    handle: () => ({ injectJavaScript: mockInjectJavaScript, stopLoading: jest.fn() }),
    onRender: (props: Record<string, any>) => {
      mockWebViewRender(props.source.uri);
      mockWebViewPropsByUrl.set(props.source.uri, props);
    }
  })
);

function createHostProps() {
  const requests: React.ComponentProps<typeof HiddenBrowserHost>['requests'] = { linuxDo: null, nodeSeek: null };
  return {
    blockedMessage: '',
    failLinuxDoBrowserFetchById: jest.fn(),
    failNodeSeekBrowserFetchById: jest.fn(),
    handleLinuxDoBrowserFetchMessage: jest.fn(),
    handleNodeSeekBrowserFetchMessage: jest.fn(),
    linuxDoBrowserWebViewRef: createRef<WebView>(),
    nodeSeekBrowserWebViewRef: createRef<WebView>(),
    onLinuxDoHttpErrorStatus: jest.fn(),
    onNodeSeekHttpErrorStatus: jest.fn(),
    onNodeSeekAccountHomeLoaded: jest.fn(),
    requests,
    linuxDoUserAgent: 'LinuxDo Agent',
    nodeSeekUserAgent: 'NodeSeek Agent'
  } satisfies React.ComponentProps<typeof HiddenBrowserHost>;
}

describe('HiddenBrowserHost', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWebViewPropsByUrl.clear();
  });

  it.each(['account', 'account-overview'] as const)(
    'routes only %s fallback reads to the forum under DoH',
    async (owner) => {
      const props = createHostProps();
      const url = 'https://www.nodeseek.com/';
      props.requests.nodeSeek = { id: 8, url, owner };
      const view = await render(
        <ManagedWebViewSession.Provider value={true}>
          <HiddenBrowserHost {...props} />
        </ManagedWebViewSession.Provider>
      );
      const read = mockWebViewPropsByUrl.get(url)!;
      expect(read.androidAppRequestOrigin).toBe('https://www.nodeseek.com');
      expect(read.androidAppRequestMode).toBe('read');
      expect(read.onShouldStartLoadWithRequest({ url: 'https://other.example/' })).toBe(false);
      await view.rerender(
        <ManagedWebViewSession.Provider value={false}>
          <HiddenBrowserHost {...props} />
        </ManagedWebViewSession.Provider>
      );
      expect(mockWebViewPropsByUrl.get(url)!.androidAppRequestMode).toBeUndefined();
      props.requests.nodeSeek = { id: 9, url, owner: 'feed' };
      await view.rerender(
        <ManagedWebViewSession.Provider value={true}>
          <HiddenBrowserHost {...props} />
        </ManagedWebViewSession.Provider>
      );
      expect(mockWebViewPropsByUrl.get(url)!.androidAppRequestOrigin).toBeUndefined();
    }
  );

  it('limits managed reads to the account document even when both sites have a hidden window', async () => {
    const props = createHostProps();
    const forum = 'https://linux.do/';
    const node = 'https://www.nodeseek.com/';
    props.requests.linuxDo = { id: 1, url: forum, owner: 'account' };
    props.requests.nodeSeek = { id: 2, url: node, owner: 'write' };
    await render(
      <ManagedWebViewSession.Provider value={true}>
        <HiddenBrowserHost {...props} />
      </ManagedWebViewSession.Provider>
    );
    expect(mockWebViewPropsByUrl.get(forum)).toMatchObject({
      androidAppRequestOrigin: 'https://linux.do',
      androidAppRequestMode: 'read'
    });
    expect(mockWebViewPropsByUrl.get(node)!.androidAppRequestMode).toBeUndefined();
    mockWebViewPropsByUrl.get(node)!.onLoad({ nativeEvent: { url: node } });
    expect(props.onNodeSeekAccountHomeLoaded).not.toHaveBeenCalled();
  });

  it('routes navigation and HTTP failures to their own document policy', async () => {
    const props = createHostProps();
    const nodeSeekUrl = 'https://www.nodeseek.com/post-1-1';
    const linuxDoUrl = 'https://linux.do/latest.json';
    props.requests.nodeSeek = { id: 3, url: nodeSeekUrl };
    props.requests.linuxDo = { id: 4, url: linuxDoUrl };
    await render(<HiddenBrowserHost {...props} />);
    const nodeSeek = mockWebViewPropsByUrl.get(nodeSeekUrl)!;
    const linuxDo = mockWebViewPropsByUrl.get(linuxDoUrl)!;

    expect(nodeSeek.onShouldStartLoadWithRequest({ url: nodeSeekUrl })).toBe(true);
    expect(linuxDo.onShouldStartLoadWithRequest({ url: linuxDoUrl })).toBe(true);
    nodeSeek.onHttpError({ nativeEvent: { url: nodeSeekUrl + '.css', statusCode: 404 } });
    for (const statusCode of [403, 404, 429]) {
      nodeSeek.onHttpError({ nativeEvent: { url: nodeSeekUrl, statusCode } });
    }
    expect(props.onNodeSeekHttpErrorStatus.mock.calls).toEqual([
      [3, 403],
      [3, 404]
    ]);
    expect(props.failNodeSeekBrowserFetchById.mock.calls).toEqual([[3, 'NodeSeek 页面返回错误 429']]);
    expect(props.onLinuxDoHttpErrorStatus).not.toHaveBeenCalled();
    expect(linuxDo.onShouldStartLoadWithRequest({ url: nodeSeekUrl })).toBe(false);
    expect(props.failLinuxDoBrowserFetchById.mock.calls).toEqual([[4, 'linux.do 页面跳转到外部地址，已停止读取']]);
  });

  it.each(['account', 'account-overview'] as const)(
    'starts the %s document window only after the requested NodeSeek homepage loads successfully',
    async (owner) => {
      const url = 'https://www.nodeseek.com/';
      const props = createHostProps();
      const loaded = props.onNodeSeekAccountHomeLoaded;
      props.requests.nodeSeek = { id: 7, url, owner };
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
      props.requests.nodeSeek = { id: 8, url, owner: 'feed' };
      await screen.rerender(<HiddenBrowserHost {...props} />);
      mockWebViewPropsByUrl.get(url)!.onLoad({ nativeEvent: { url } });
      expect(loaded).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['nodeSeek', 'linuxDo'] as const)(
    'ignores retired %s load and process callbacks without disrupting the next renderer',
    async (site) => {
      const url = site === 'nodeSeek' ? 'https://www.nodeseek.com/post-1-1' : 'https://linux.do/latest.json';
      const props = createHostProps();
      props.requests[site] = { id: 1, url };
      const otherSite = site === 'nodeSeek' ? 'linuxDo' : 'nodeSeek';
      props.requests[otherSite] = {
        id: 3,
        url: otherSite === 'linuxDo' ? 'https://linux.do/' : 'https://www.nodeseek.com/'
      };
      const view = await render(<HiddenBrowserHost {...props} />);
      const retiredLoadEnd = mockWebViewPropsByUrl.get(url)?.onLoadEnd;
      const retiredProcessGone = mockWebViewPropsByUrl.get(url)?.onRenderProcessGone;
      props.requests = { ...props.requests, [site]: { id: 2, url } };
      props[`${site}UserAgent`] = '';
      await view.rerender(<HiddenBrowserHost {...props} />);
      const rendererRef = site === 'nodeSeek' ? props.nodeSeekBrowserWebViewRef : props.linuxDoBrowserWebViewRef;
      const renderer = rendererRef.current;
      expect(renderer).not.toBeNull();
      await act(async () => retiredLoadEnd());

      expect(mockInjectJavaScript).not.toHaveBeenCalled();
      await act(async () => retiredProcessGone());
      expect(rendererRef.current).toBe(renderer);
      const { failLinuxDoBrowserFetchById: linuxDo, failNodeSeekBrowserFetchById: nodeSeek } = props;
      const failures = { linuxDo, nodeSeek };
      expect(failures[site].mock.calls.map(([id]) => id)).not.toContain(2);
      expect(failures[otherSite]).not.toHaveBeenCalled();
      mockWebViewPropsByUrl.get(url)?.onLoadEnd();
      expect(mockInjectJavaScript).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps shared site WebViews cookie-clean and unmounted while blocked', async () => {
    const props = createHostProps();
    const { failLinuxDoBrowserFetchById, failNodeSeekBrowserFetchById } = props;
    props.requests.linuxDo = { id: 2, url: 'https://linux.do/latest.json' };
    props.requests.nodeSeek = { id: 1, url: 'https://www.nodeseek.com/post-1-1' };
    const view = await render(<HiddenBrowserHost {...props} />);

    expect(mockWebViewPropsByUrl.get('https://www.nodeseek.com/post-1-1')?.source).toEqual({
      uri: 'https://www.nodeseek.com/post-1-1'
    });
    expect(mockWebViewPropsByUrl.get('https://linux.do/latest.json')?.source).toEqual({
      uri: 'https://linux.do/latest.json'
    });

    expect(props.linuxDoBrowserWebViewRef.current).not.toBeNull();
    expect(props.nodeSeekBrowserWebViewRef.current).not.toBeNull();
    await view.rerender(<HiddenBrowserHost {...props} blockedMessage="代理状态切换中" />);
    expect(failNodeSeekBrowserFetchById).toHaveBeenCalledWith(1, '代理状态切换中');
    expect(failLinuxDoBrowserFetchById).toHaveBeenCalledWith(2, '代理状态切换中');
    expect(props.linuxDoBrowserWebViewRef.current).toBeNull();
    expect(props.nodeSeekBrowserWebViewRef.current).toBeNull();
  });

  it.each(['account', 'topic', undefined] as const)(
    'starts the full NodeSeek %s polling script before load end and retains the load-end fallback',
    async (owner) => {
      const url = 'https://www.nodeseek.com/';
      const props = createHostProps();
      props.requests.nodeSeek = { id: 3, url, owner };
      await render(<HiddenBrowserHost {...props} />);

      const script = nodeSeekBrowserDocument(3, owner);
      expect(mockWebViewPropsByUrl.get(url)?.injectedJavaScriptBeforeContentLoaded).toBe(script);
      expect(mockInjectJavaScript).not.toHaveBeenCalled();
      mockWebViewPropsByUrl.get(url)?.onLoadEnd();

      expect(mockInjectJavaScript).toHaveBeenCalledTimes(1);
      expect(mockInjectJavaScript).toHaveBeenCalledWith(script);
    }
  );

  it('inspects a main-document 429 instead of failing before DOM classification', async () => {
    const props = createHostProps();
    const { failLinuxDoBrowserFetchById, onLinuxDoHttpErrorStatus } = props;
    const url = 'https://linux.do/latest.json';
    props.requests.linuxDo = { id: 7, url };
    await render(<HiddenBrowserHost {...props} />);

    const page = mockWebViewPropsByUrl.get(url)!;
    page.onHttpError({ nativeEvent: { statusCode: 429, url } });
    page.onLoadEnd();

    expect(onLinuxDoHttpErrorStatus).toHaveBeenCalledWith(7, { url, statusCode: 429 });
    expect(failLinuxDoBrowserFetchById).not.toHaveBeenCalled();
    expect(mockInjectJavaScript).toHaveBeenCalledWith(expect.stringContaining('linuxdo-browser-fetch'));
  });

  it('preserves an early HTTP error through history and the first main-frame event, then clears it on a new document', async () => {
    const props = createHostProps();
    const { onLinuxDoHttpErrorStatus } = props;
    const url = 'https://linux.do/latest.json';
    props.requests.linuxDo = { id: 8, url };
    await render(<HiddenBrowserHost {...props} />);

    const page = mockWebViewPropsByUrl.get(url)!;
    page.onHttpError({ nativeEvent: { statusCode: 429, url } });
    page.onLoadStart?.({ nativeEvent: { url, loading: false } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([[8, { url, statusCode: 429 }]]);

    page.onMainFrameLoadStart({ nativeEvent: { url } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([[8, { url, statusCode: 429 }]]);

    page.onMainFrameLoadStart({ nativeEvent: { url } });
    expect(onLinuxDoHttpErrorStatus.mock.calls).toEqual([
      [8, { url, statusCode: 429 }],
      [8, undefined]
    ]);
  });

  it('keeps the unrelated hidden-browser request running when the other renderer exits', async () => {
    const props = createHostProps();
    const { failLinuxDoBrowserFetchById, failNodeSeekBrowserFetchById, linuxDoBrowserWebViewRef } = props;
    props.requests.linuxDo = { id: 12, url: 'https://linux.do/latest.json' };
    props.requests.nodeSeek = { id: 11, url: 'https://www.nodeseek.com/post-11-1' };
    await render(<HiddenBrowserHost {...props} />);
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
