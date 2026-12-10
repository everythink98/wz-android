import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import {
  buildStage2ShellHtml,
  getCustomLoginSiteOrigin,
  isTrustedCustomLoginMessageOrigin,
  parseStage2BridgeMessage,
  type Stage2ResultMessage
} from '@/platform/network/customLoginScripts';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { CustomLoginStage2Request } from '../useCustomLoginController';

const ALLOW_ALL_ORIGINS = ['*'] as const;
const EMPTY_SUBFRAME_ORIGINS: readonly string[] = [];
const STAGE2_SHELL_TIMEOUT_MS = 35_000;

export type CleanAuthSubmitRequest = Pick<CustomLoginStage2Request, 'site' | 'attemptId' | 'submitScript'>;

export type CleanAuthSubmitWebViewProps = {
  request: CleanAuthSubmitRequest;
  testID?: string;
  onResult: (result: Stage2ResultMessage) => void;
  canSubmit?: (request: CleanAuthSubmitRequest) => boolean | 'already-sent';
  onWebViewMountChange?: (mounted: boolean) => void;
};

const styles = StyleSheet.create({
  hiddenHost: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 1,
    height: 1,
    overflow: 'hidden',
    opacity: 0,
    zIndex: -1,
    elevation: -1
  },
  webView: {
    flex: 0,
    width: 1,
    height: 1,
    opacity: 0,
    backgroundColor: 'transparent'
  },
  errorPlaceholder: {
    flex: 1,
    backgroundColor: 'transparent'
  }
});

export function CleanAuthSubmitWebView({
  request,
  testID,
  onResult,
  canSubmit,
  onWebViewMountChange
}: CleanAuthSubmitWebViewProps) {
  const webViewRef = useRef<WebView | null>(null);
  const injectedAttemptRef = useRef<string | null>(null);
  const settledAttemptRef = useRef<string | null>(null);
  const callbacks = useCommittedRef({ onResult, canSubmit, onWebViewMountChange });
  const requestRef = useCommittedRef(request);

  const targetOrigin = getCustomLoginSiteOrigin(request.site);
  const allowedOrigins = useMemo(() => [targetOrigin] as const, [targetOrigin]);
  const html = useMemo(() => buildStage2ShellHtml(request.site, request.attemptId), [request.site, request.attemptId]);
  const source = useMemo(() => ({ html, baseUrl: `${targetOrigin}/` }), [html, targetOrigin]);

  const emitOnce = useCallback(
    (result: Stage2ResultMessage) => {
      if (settledAttemptRef.current === result.attemptId) return;
      settledAttemptRef.current = result.attemptId;
      callbacks.current.onResult(result);
    },
    [callbacks]
  );

  const reportMount = useCallback(
    (mounted: boolean) => {
      callbacks.current.onWebViewMountChange?.(mounted);
    },
    [callbacks]
  );

  useLayoutEffect(() => {
    reportMount(true);
    return () => {
      reportMount(false);
    };
  }, [reportMount, request.attemptId, request.site]);

  useEffect(() => {
    const { attemptId, site } = request;
    const timer = setTimeout(() => {
      emitOnce({
        type: 'stage2-result',
        site,
        attemptId,
        outcome: 'uncertain',
        writeSent: injectedAttemptRef.current === attemptId,
        reason: 'timeout',
        message: '站点响应超时，正在核对登录状态。'
      });
    }, STAGE2_SHELL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [emitOnce, request]);

  const handleMessage = (event: WebViewMessageEvent) => {
    if (!webViewRef.current) return;
    const active = requestRef.current;
    if (!isTrustedCustomLoginMessageOrigin(active.site, event.nativeEvent.url)) return;
    const message = parseStage2BridgeMessage(event.nativeEvent.data, active.site, active.attemptId);
    if (!message) return;

    if (message.type === 'stage2-ready') {
      if (injectedAttemptRef.current === active.attemptId || settledAttemptRef.current === active.attemptId) return;
      const permission = callbacks.current.canSubmit?.(active);
      if (permission === false || permission === 'already-sent') {
        emitOnce({
          type: 'stage2-result',
          site: active.site,
          attemptId: active.attemptId,
          outcome: 'uncertain',
          writeSent: permission === 'already-sent',
          reason: 'stale'
        });
        return;
      }
      injectedAttemptRef.current = active.attemptId;
      try {
        webViewRef.current.injectJavaScript(active.submitScript);
      } catch (error) {
        const messageText = error instanceof Error ? error.message : '登录提交参数无效。';
        emitOnce({
          type: 'stage2-result',
          site: active.site,
          attemptId: active.attemptId,
          outcome: 'uncertain',
          writeSent: false,
          reason: 'script-build-error',
          message: messageText
        });
      }
      return;
    }

    emitOnce(message);
  };

  const handleWebViewFailure = (reason: 'webview-error' | 'renderer-gone', message: string) => {
    const active = requestRef.current;
    if (settledAttemptRef.current === active.attemptId) return;
    settledAttemptRef.current = active.attemptId;
    callbacks.current.onResult({
      type: 'stage2-result',
      site: active.site,
      attemptId: active.attemptId,
      outcome: 'uncertain',
      writeSent: injectedAttemptRef.current === active.attemptId,
      reason,
      message
    });
  };

  return (
    <View
      collapsable={false}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.hiddenHost}
    >
      <WebView
        key={`${request.site}:${request.attemptId}`}
        ref={webViewRef}
        testID={testID ?? 'stage2-clean-submit-webview'}
        source={source}
        originWhitelist={ALLOW_ALL_ORIGINS as unknown as string[]}
        androidNavigationAllowedOrigins={allowedOrigins}
        androidNavigationAllowedSubframeOrigins={EMPTY_SUBFRAME_ORIGINS}
        androidBlockAllMainFrameNavigations={true}
        androidLayerType="hardware"
        javaScriptEnabled
        javaScriptCanOpenWindowsAutomatically={false}
        domStorageEnabled
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        mixedContentMode="never"
        setSupportMultipleWindows={false}
        onMessage={handleMessage}
        onError={() => handleWebViewFailure('webview-error', '安全提交通道异常，正在核对登录状态。')}
        onRenderProcessGone={() => handleWebViewFailure('renderer-gone', '安全提交进程已停止，正在核对登录状态。')}
        style={styles.webView}
        containerStyle={styles.webView}
        renderError={() => <View style={styles.errorPlaceholder} />}
      />
    </View>
  );
}
