import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { View } from 'react-native';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import { AppWebView, ManagedWebViewSession } from '@/ui/AppWebView';
import {
  buildStage2ShellHtml,
  getCustomLoginSiteOrigin,
  isTrustedCustomLoginMessageOrigin,
  parseStage2BridgeMessage,
  type Stage2ResultMessage
} from '../customLoginScripts';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { hiddenBrowserStyles } from '../accountHostStyles';
import type { CustomLoginStage2Request } from '../useCustomLoginController';

const ALLOW_ALL_ORIGINS = ['*'] as const;
const EMPTY_SUBFRAME_ORIGINS: readonly string[] = [];
const STAGE2_SHELL_TIMEOUT_MS = 35_000;

export type CleanAuthSubmitRequest = CustomLoginStage2Request;

type CleanAuthSubmitWebViewProps = {
  userAgent?: string;
  action: 'credentials' | 'logout';
  request: CleanAuthSubmitRequest;
  testID?: string;
  onResult: (result: Stage2ResultMessage) => void;
  canSubmit: (request: CleanAuthSubmitRequest) => boolean | 'already-sent';
  onWebViewMount?: () => () => void;
};

export function CleanAuthSubmitWebView({
  userAgent,
  action,
  request,
  testID,
  onResult,
  canSubmit,
  onWebViewMount
}: CleanAuthSubmitWebViewProps) {
  const webViewRef = useRef<WebView | null>(null);
  const injectedAttemptRef = useRef<string | null>(null);
  const settledAttemptRef = useRef<string | null>(null);
  const callbacks = useCommittedRef({ onResult, canSubmit });
  const requestRef = useCommittedRef(request);

  const protectedWrite = useContext(ManagedWebViewSession);
  const targetOrigin = getCustomLoginSiteOrigin(request.site);
  const allowedOrigins = useMemo(() => [targetOrigin] as const, [targetOrigin]);
  const html = useMemo(
    () => buildStage2ShellHtml(request.site, request.attemptId, protectedWrite),
    [protectedWrite, request.site, request.attemptId]
  );
  const source = useMemo(() => ({ html, baseUrl: `${targetOrigin}/` }), [html, targetOrigin]);

  const generation = `${request.site}:${request.attemptId}:${action}:${protectedWrite}`;
  const { isCurrent: isCurrentDocument } = useWebViewDocumentMount(onWebViewMount, generation);

  const emitOnce = useCallback(
    (result: Stage2ResultMessage) => {
      if (!isCurrentDocument() || settledAttemptRef.current === result.attemptId) return;
      settledAttemptRef.current = result.attemptId;
      callbacks.current.onResult(result);
    },
    [callbacks, isCurrentDocument]
  );

  const emitUncertain = useCallback(
    (
      target: Pick<CleanAuthSubmitRequest, 'site' | 'attemptId'>,
      reason: Extract<Stage2ResultMessage, { outcome: 'uncertain' }>['reason'],
      writeSent: boolean,
      message?: string
    ) => {
      emitOnce({
        type: 'stage2-result',
        site: target.site,
        attemptId: target.attemptId,
        outcome: 'uncertain',
        writeSent,
        reason,
        ...(message !== undefined ? { message } : {})
      });
    },
    [emitOnce]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      emitUncertain(
        request,
        'timeout',
        injectedAttemptRef.current === request.attemptId,
        '站点响应超时，正在核对登录状态。'
      );
    }, STAGE2_SHELL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [emitUncertain, request]);

  const handleMessage = (event: WebViewMessageEvent) => {
    if (!isCurrentDocument() || !webViewRef.current) return;
    const active = requestRef.current;
    if (!isTrustedCustomLoginMessageOrigin(active.site, event.nativeEvent.url)) return;
    const message = parseStage2BridgeMessage(event.nativeEvent.data, active.site, active.attemptId);
    if (!message) return;

    if (message.type === 'stage2-ready') {
      if (injectedAttemptRef.current === active.attemptId || settledAttemptRef.current === active.attemptId) return;
      const permission = callbacks.current.canSubmit(active);
      if (permission !== true) {
        emitUncertain(active, 'stale', permission === 'already-sent');
        return;
      }
      injectedAttemptRef.current = active.attemptId;
      try {
        webViewRef.current.injectJavaScript(active.submitScript);
      } catch (error) {
        emitUncertain(
          active,
          'script-build-error',
          false,
          error instanceof Error ? error.message : '登录提交参数无效。'
        );
      }
      return;
    }

    emitOnce(message);
  };

  const handleWebViewFailure = (reason: 'webview-error' | 'renderer-gone', message: string) => {
    const active = requestRef.current;
    emitUncertain(active, reason, injectedAttemptRef.current === active.attemptId, message);
  };

  return (
    <View
      collapsable={false}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={hiddenBrowserStyles.host}
    >
      <AppWebView
        intent={{ purpose: action, origins: allowedOrigins, locked: true }}
        userAgent={userAgent || undefined}
        key={generation}
        ref={webViewRef}
        testID={testID ?? 'stage2-clean-submit-webview'}
        source={source}
        originWhitelist={ALLOW_ALL_ORIGINS as unknown as string[]}
        androidNavigationAllowedSubframeOrigins={EMPTY_SUBFRAME_ORIGINS}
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
        style={hiddenBrowserStyles.webView}
        containerStyle={hiddenBrowserStyles.webView}
        renderError={() => <View style={hiddenBrowserStyles.errorPlaceholder} />}
      />
    </View>
  );
}
