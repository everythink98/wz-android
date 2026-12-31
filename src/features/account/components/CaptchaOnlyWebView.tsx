import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import { useEffect, useMemo, useRef } from 'react';
import { View } from 'react-native';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import { AppWebView } from '@/ui/AppWebView';
import type { CustomLoginSite, Stage1CaptchaPayload, Stage1CaptchaProvider } from '@/domain/session/customLoginMachine';
import {
  buildStage1CaptchaHtml,
  buildStage1TurnstileResetScript,
  getCustomLoginSiteOrigin,
  getStage1AllowedSubframeOrigins,
  isTrustedCustomLoginMessageOrigin,
  parseStage1BridgeMessage,
  type Stage1CaptchaTheme,
  type Stage1ErrorReason,
  type Stage1Status
} from '../customLoginScripts';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createCaptchaOnlyWebViewStyles } from '../loginStyles';

const ALLOW_ALL_ORIGINS = ['*'] as const;

export type CaptchaOnlyErrorReason = Stage1ErrorReason | 'renderer-gone' | 'webview-error';

type CaptchaOnlyError = {
  reason: CaptchaOnlyErrorReason;
  message: string;
  code?: string;
};

export type CaptchaOnlyWebViewProps = {
  userAgent?: string;
  site: CustomLoginSite;
  provider: Stage1CaptchaProvider;
  nonce: string;
  theme: Stage1CaptchaTheme;
  containerWidth?: number;
  resetTrigger?: number;
  fillContainer?: boolean;
  testID?: string;
  onToken: (payload: Stage1CaptchaPayload) => void;
  onStatus?: (status: Stage1Status) => void;
  onChallengeChange?: (open: boolean) => void;
  onExpired?: () => void;
  onClose?: (reason: 'userDismiss') => void;
  onError?: (error: CaptchaOnlyError) => void;
  onWebViewMount?: () => () => void;
};

export function CaptchaOnlyWebView({
  userAgent,
  site,
  provider,
  nonce,
  theme,
  containerWidth,
  resetTrigger = 0,
  fillContainer = false,
  testID,
  onToken,
  onStatus,
  onChallengeChange,
  onExpired,
  onClose,
  onError,
  onWebViewMount
}: CaptchaOnlyWebViewProps) {
  const { styles } = useReaderThemeStyles(createCaptchaOnlyWebViewStyles);
  const webViewRef = useRef<WebView | null>(null);
  const initialResetRef = useRef(resetTrigger);
  const callbacks = useCommittedRef({
    onToken,
    onStatus,
    onChallengeChange,
    onExpired,
    onClose,
    onError
  });

  const targetOrigin = getCustomLoginSiteOrigin(site);
  const allowedOrigins = useMemo(() => [targetOrigin] as const, [targetOrigin]);
  const allowedSubframeOrigins = useMemo(() => getStage1AllowedSubframeOrigins(provider), [provider]);
  const html = useMemo(
    () => buildStage1CaptchaHtml({ site, provider, nonce, theme, containerWidth }),
    [site, provider, nonce, theme, containerWidth]
  );
  const source = useMemo(() => ({ html, baseUrl: `${targetOrigin}/` }), [html, targetOrigin]);

  const generation = `${site}:${provider}:${nonce}`;
  const { isCurrent: isCurrentDocument } = useWebViewDocumentMount(onWebViewMount, generation);

  useEffect(() => {
    if (!isCurrentDocument() || provider !== 'turnstile') return;
    if (resetTrigger === initialResetRef.current) return;
    initialResetRef.current = resetTrigger;
    webViewRef.current?.injectJavaScript(buildStage1TurnstileResetScript());
  }, [isCurrentDocument, provider, resetTrigger]);

  const handleMessage = (event: WebViewMessageEvent) => {
    if (!isCurrentDocument()) return;
    if (!isTrustedCustomLoginMessageOrigin(site, event.nativeEvent.url)) return;
    const message = parseStage1BridgeMessage(event.nativeEvent.data, site, nonce);
    if (!message || message.provider !== provider) return;

    switch (message.type) {
      case 'stage1-status':
        callbacks.current.onStatus?.(message.status);
        return;
      case 'stage1-challenge':
        callbacks.current.onChallengeChange?.(message.open);
        return;
      case 'stage1-token':
        callbacks.current.onToken(message.payload);
        return;
      case 'stage1-expired':
        callbacks.current.onExpired?.();
        return;
      case 'stage1-close':
        callbacks.current.onClose?.(message.reason);
        return;
      case 'stage1-error':
        callbacks.current.onError?.({
          reason: message.reason,
          message: message.message,
          ...(message.code ? { code: message.code } : {})
        });
    }
  };

  const emitWebViewError = (reason: 'webview-error' | 'renderer-gone', message: string) => {
    if (isCurrentDocument()) callbacks.current.onError?.({ reason, message });
  };

  const containerStyle = fillContainer ? styles.popupHost : styles.inlineHost;

  return (
    <View collapsable={false} style={containerStyle} testID={testID ? `${testID}-container` : undefined}>
      <AppWebView
        intent={{ purpose: 'navigation', origins: allowedOrigins, locked: true }}
        userAgent={userAgent || undefined}
        key={generation}
        ref={webViewRef}
        testID={testID ?? `stage1-captcha-webview-${provider}`}
        source={source}
        originWhitelist={ALLOW_ALL_ORIGINS as unknown as string[]}
        androidNavigationAllowedSubframeOrigins={allowedSubframeOrigins}
        androidLayerType="hardware"
        javaScriptEnabled
        javaScriptCanOpenWindowsAutomatically={false}
        domStorageEnabled
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        mixedContentMode="never"
        setSupportMultipleWindows={false}
        scrollEnabled={fillContainer}
        nestedScrollEnabled={fillContainer}
        overScrollMode="never"
        onMessage={handleMessage}
        onError={() => emitWebViewError('webview-error', '人机验证组件加载失败，请重试。')}
        onRenderProcessGone={() => emitWebViewError('renderer-gone', '人机验证组件已停止，请重试。')}
        style={styles.webView}
        renderError={() => <View style={styles.webView} />}
      />
    </View>
  );
}
