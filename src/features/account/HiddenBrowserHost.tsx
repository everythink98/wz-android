import { memo, useCallback, useEffect, useRef, type RefObject } from 'react';
import { View } from 'react-native';
import type { WebView, WebViewMessageEvent, WebViewProps } from 'react-native-webview';
import { AppWebView } from '@/ui/AppWebView';
import type { WebViewHttpError } from 'react-native-webview/lib/WebViewTypes';
import { isAccountBrowserRead } from '@/platform/network/browserFetchIntent';
import { linuxDoBrowserDocument, nodeSeekBrowserDocument } from '@/sources/browserDocuments';
import { isBrowserReadPair } from '@/sources/browserReadGateway';
import { hiddenBrowserStyles } from './accountHostStyles';
import { shouldHandleBrowserHttpError, type BrowserFetchRequestView } from './browserFetchQueue';

type FailBrowserFetch = (requestId: number, message: string, options?: { skipStopLoading?: boolean }) => void;

type HiddenBrowserDocumentProps = {
  request: BrowserFetchRequestView;
  browserRef: RefObject<WebView | null>;
  userAgent: string;
  fail: FailBrowserFetch;
  onMessage: (event: WebViewMessageEvent) => void;
} & (
  | {
      site: 'nodeseek';
      onHttpErrorStatus: (requestId: number, statusCode?: number) => void;
      onAccountHomeLoaded: (requestId: number) => void;
    }
  | {
      site: 'linuxdo';
      onHttpErrorStatus: (requestId: number, error?: WebViewHttpError) => void;
    }
);

const HiddenBrowserDocument = memo(function HiddenBrowserDocument(props: HiddenBrowserDocumentProps) {
  const { site, browserRef, fail } = props;
  const { id, owner, url: requestUrl } = props.request;
  const accountRead = isAccountBrowserRead(owner);
  const siteName = site === 'nodeseek' ? 'NodeSeek' : 'linux.do';
  const script = site === 'nodeseek' ? nodeSeekBrowserDocument(id, owner) : linuxDoBrowserDocument(id, owner);
  const documentRef = useRef<WebView | null>(null);
  const frame = useRef<{
    url?: string;
    errorUrl?: string;
    nextError?: WebViewHttpError;
  }>({});
  const bindDocument = useCallback(
    (view: WebView | null) => {
      documentRef.current = view;
      browserRef.current = view;
    },
    [browserRef]
  );

  const isAllowedUrl = (candidate: string) => isBrowserReadPair(site, candidate, requestUrl);
  const handleHttpError = (error: WebViewHttpError) => {
    if (!shouldHandleBrowserHttpError(requestUrl, error.url, isAllowedUrl)) return;
    if (props.site === 'linuxdo') {
      props.onHttpErrorStatus(id, error);
    } else if (error.statusCode === 403 || error.statusCode === 404) {
      props.onHttpErrorStatus(id, error.statusCode);
    } else {
      fail(id, `NodeSeek 页面返回错误 ${error.statusCode}`);
    }
  };
  const handleLoad: WebViewProps['onLoad'] =
    props.site === 'nodeseek'
      ? (event) => {
          const loadedUrl = event?.nativeEvent?.url;
          if (
            accountRead &&
            loadedUrl &&
            isAllowedUrl(loadedUrl) &&
            new URL(requestUrl).pathname === '/' &&
            new URL(loadedUrl).pathname === '/'
          ) {
            props.onAccountHomeLoaded(id);
          }
        }
      : undefined;

  return (
    <AppWebView
      intent={accountRead ? { purpose: 'read', site } : undefined}
      ref={bindDocument}
      source={{ uri: requestUrl }}
      javaScriptEnabled
      javaScriptCanOpenWindowsAutomatically={false}
      sharedCookiesEnabled
      setSupportMultipleWindows={false}
      thirdPartyCookiesEnabled
      userAgent={props.userAgent}
      onShouldStartLoadWithRequest={(request) => {
        if (!request.url || isAllowedUrl(request.url)) return true;
        fail(id, `${siteName} 页面跳转到外部地址，已停止读取`);
        return false;
      }}
      injectedJavaScriptBeforeContentLoaded={site === 'nodeseek' ? script : undefined}
      containerStyle={hiddenBrowserStyles.webView}
      style={hiddenBrowserStyles.webView}
      onMainFrameLoadStart={({ nativeEvent }) => {
        if (!documentRef.current) return;
        const url = nativeEvent.url.split('#', 1)[0];
        const previous = frame.current;
        const earlyError = previous.nextError;
        const firstCommitOfFailedDocument = previous.url === undefined && previous.errorUrl === url;
        frame.current = { url, errorUrl: firstCommitOfFailedDocument ? url : undefined };
        if (!firstCommitOfFailedDocument && previous.errorUrl !== undefined) props.onHttpErrorStatus(id, undefined);
        if (earlyError?.url?.split('#', 1)[0] === url) {
          frame.current.errorUrl = url;
          handleHttpError(earlyError);
        }
      }}
      onLoadEnd={() => documentRef.current?.injectJavaScript(script)}
      onLoad={handleLoad}
      onMessage={props.onMessage}
      onError={({ nativeEvent }) => fail(id, nativeEvent.description || `${siteName} 页面加载失败`)}
      onHttpError={({ nativeEvent }) => {
        if (!documentRef.current) return;
        const url = nativeEvent.url?.split('#', 1)[0];
        if (url && frame.current.url !== undefined && frame.current.url !== url) {
          frame.current.nextError = nativeEvent;
          return;
        }
        frame.current.errorUrl = url ?? '';
        handleHttpError(nativeEvent);
      }}
      onRenderProcessGone={() => fail(id, `${siteName} 页面读取进程已停止`, { skipStopLoading: true })}
      renderError={() => <View style={hiddenBrowserStyles.webView} />}
    />
  );
});

export function HiddenBrowserHost({
  blockedMessage,
  failLinuxDoBrowserFetchById,
  failNodeSeekBrowserFetchById,
  handleLinuxDoBrowserFetchMessage,
  handleNodeSeekBrowserFetchMessage,
  linuxDoBrowserWebViewRef,
  nodeSeekBrowserWebViewRef,
  onLinuxDoHttpErrorStatus,
  onNodeSeekHttpErrorStatus,
  onNodeSeekAccountHomeLoaded,
  requests: { linuxDo: linuxDoRequest, nodeSeek: nodeSeekRequest },
  linuxDoUserAgent,
  nodeSeekUserAgent
}: {
  blockedMessage: string;
  failLinuxDoBrowserFetchById: FailBrowserFetch;
  failNodeSeekBrowserFetchById: FailBrowserFetch;
  handleLinuxDoBrowserFetchMessage: (event: WebViewMessageEvent) => void;
  handleNodeSeekBrowserFetchMessage: (event: WebViewMessageEvent) => void;
  linuxDoBrowserWebViewRef: RefObject<WebView | null>;
  nodeSeekBrowserWebViewRef: RefObject<WebView | null>;
  onLinuxDoHttpErrorStatus: (requestId: number, error?: WebViewHttpError) => void;
  onNodeSeekHttpErrorStatus: (requestId: number, statusCode?: number) => void;
  onNodeSeekAccountHomeLoaded: (requestId: number) => void;
  requests: Record<'linuxDo' | 'nodeSeek', BrowserFetchRequestView | null>;
  linuxDoUserAgent: string;
  nodeSeekUserAgent: string;
}) {
  useEffect(() => {
    if (!blockedMessage) return;
    if (nodeSeekRequest) failNodeSeekBrowserFetchById(nodeSeekRequest.id, blockedMessage);
    if (linuxDoRequest) failLinuxDoBrowserFetchById(linuxDoRequest.id, blockedMessage);
  }, [blockedMessage, failLinuxDoBrowserFetchById, failNodeSeekBrowserFetchById, linuxDoRequest, nodeSeekRequest]);

  if (blockedMessage) return null;
  return (
    <>
      {nodeSeekRequest ? (
        <View pointerEvents="none" style={hiddenBrowserStyles.host}>
          <HiddenBrowserDocument
            key={nodeSeekRequest.id}
            site="nodeseek"
            request={nodeSeekRequest}
            browserRef={nodeSeekBrowserWebViewRef}
            userAgent={nodeSeekRequest.userAgent || nodeSeekUserAgent}
            fail={failNodeSeekBrowserFetchById}
            onMessage={handleNodeSeekBrowserFetchMessage}
            onHttpErrorStatus={onNodeSeekHttpErrorStatus}
            onAccountHomeLoaded={onNodeSeekAccountHomeLoaded}
          />
        </View>
      ) : null}
      {linuxDoRequest ? (
        <View pointerEvents="none" style={hiddenBrowserStyles.host}>
          <HiddenBrowserDocument
            key={linuxDoRequest.id}
            site="linuxdo"
            request={linuxDoRequest}
            browserRef={linuxDoBrowserWebViewRef}
            userAgent={linuxDoRequest.userAgent || linuxDoUserAgent}
            fail={failLinuxDoBrowserFetchById}
            onMessage={handleLinuxDoBrowserFetchMessage}
            onHttpErrorStatus={onLinuxDoHttpErrorStatus}
          />
        </View>
      ) : null}
    </>
  );
}
