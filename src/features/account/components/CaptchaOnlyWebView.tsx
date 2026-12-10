import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { CustomLoginSite, Stage1CaptchaPayload, Stage1CaptchaProvider } from '@/domain/session/customLoginMachine';
import {
  buildStage1CaptchaHtml,
  buildStage1TurnstileResetScript,
  getCustomLoginSiteOrigin,
  getStage1AllowedSubframeOrigins,
  isTrustedCustomLoginMessageOrigin,
  parseStage1BridgeMessage,
  type Stage1CaptchaTheme
} from '@/platform/network/customLoginScripts';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { ReaderTheme } from '@/ui/theme/tokens';

const ALLOW_ALL_ORIGINS = ['*'] as const;

export type CaptchaOnlyErrorReason =
  | 'load-timeout'
  | 'ready-timeout'
  | 'verify-timeout'
  | 'sdk-error'
  | 'verify-failed'
  | 'widget-error'
  | 'renderer-gone'
  | 'webview-error';

export type CaptchaOnlyError = {
  reason: CaptchaOnlyErrorReason;
  message: string;
  code?: string;
};

export type CaptchaOnlyWebViewProps = {
  site: CustomLoginSite;
  provider: Stage1CaptchaProvider;
  nonce: string;
  siteKey?: string;
  theme: Stage1CaptchaTheme;
  locale?: string;
  containerWidth?: number;
  action?: string;
  resetTrigger?: number;
  height?: number;
  fillContainer?: boolean;
  testID?: string;
  onToken: (payload: Stage1CaptchaPayload) => void;
  onStatus?: (status: 'loading' | 'ready' | 'slow') => void;
  onChallengeChange?: (open: boolean) => void;
  onExpired?: () => void;
  onClose?: (reason: 'userDismiss') => void;
  onError?: (error: CaptchaOnlyError) => void;
  onWebViewMountChange?: (mounted: boolean) => void;
};

function createStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    inlineHost: {
      width: '100%',
      backgroundColor: 'transparent',
      overflow: 'hidden'
    },
    popupHost: {
      flex: 1,
      width: '100%',
      backgroundColor: theme.surface
    },
    webView: {
      flex: 1,
      backgroundColor: 'transparent'
    },
    errorPlaceholder: {
      flex: 1,
      backgroundColor: 'transparent'
    }
  });
}

export function CaptchaOnlyWebView({
  site,
  provider,
  nonce,
  siteKey,
  theme,
  locale,
  containerWidth,
  action,
  resetTrigger = 0,
  height = 72,
  fillContainer = false,
  testID,
  onToken,
  onStatus,
  onChallengeChange,
  onExpired,
  onClose,
  onError,
  onWebViewMountChange
}: CaptchaOnlyWebViewProps) {
  const { styles } = useReaderThemeStyles(createStyles);
  const webViewRef = useRef<WebView | null>(null);
  const mountedRef = useRef(false);
  const initialResetRef = useRef(resetTrigger);
  const callbacks = useCommittedRef({
    onToken,
    onStatus,
    onChallengeChange,
    onExpired,
    onClose,
    onError,
    onWebViewMountChange
  });

  const targetOrigin = getCustomLoginSiteOrigin(site);
  const allowedOrigins = useMemo(() => [targetOrigin] as const, [targetOrigin]);
  const allowedSubframeOrigins = useMemo(() => getStage1AllowedSubframeOrigins(provider), [provider]);
  const html = useMemo(
    () =>
      buildStage1CaptchaHtml({
        site,
        provider,
        nonce,
        siteKey,
        theme,
        locale,
        containerWidth,
        action
      }),
    [site, provider, nonce, siteKey, theme, locale, containerWidth, action]
  );
  const source = useMemo(() => ({ html, baseUrl: `${targetOrigin}/` }), [html, targetOrigin]);

  const reportMount = useCallback(
    (mounted: boolean) => {
      callbacks.current.onWebViewMountChange?.(mounted);
    },
    [callbacks]
  );

  useLayoutEffect(() => {
    mountedRef.current = true;
    reportMount(true);
    return () => {
      // Never call injectJavaScript during unmount: on React Native Fabric the native viewState
      // is already torn down, causing RetryableMountingLayerException. In-document SDK teardown
      // runs via success/close/error/pagehide handlers, and RNCWebView destroys the instance natively.
      mountedRef.current = false;
      reportMount(false);
    };
  }, [nonce, provider, reportMount, site]);

  useEffect(() => {
    if (!mountedRef.current || provider !== 'turnstile') return;
    if (resetTrigger === initialResetRef.current) return;
    initialResetRef.current = resetTrigger;
    webViewRef.current?.injectJavaScript(buildStage1TurnstileResetScript());
  }, [provider, resetTrigger]);

  const handleMessage = (event: WebViewMessageEvent) => {
    if (!mountedRef.current) return;
    if (!isTrustedCustomLoginMessageOrigin(site, event.nativeEvent.url)) return;
    const message = parseStage1BridgeMessage(event.nativeEvent.data, site, nonce);
    if (!message || message.provider !== provider) return;

    if (message.type === 'stage1-status') {
      callbacks.current.onStatus?.(message.status);
      return;
    }
    if (message.type === 'stage1-challenge') {
      callbacks.current.onChallengeChange?.(message.open);
      return;
    }
    if (message.type === 'stage1-token') {
      callbacks.current.onToken(message.payload);
      return;
    }
    if (message.type === 'stage1-expired') {
      callbacks.current.onExpired?.();
      return;
    }
    if (message.type === 'stage1-close') {
      callbacks.current.onClose?.(message.reason);
      return;
    }
    callbacks.current.onError?.({
      reason: message.reason,
      message: message.message,
      ...(message.code ? { code: message.code } : {})
    });
  };

  const handleWebViewError = () => {
    if (!mountedRef.current) return;
    callbacks.current.onError?.({
      reason: 'webview-error',
      message: '人机验证组件加载失败，请重试。'
    });
  };

  const handleRenderProcessGone = () => {
    if (!mountedRef.current) return;
    callbacks.current.onError?.({
      reason: 'renderer-gone',
      message: '人机验证组件已停止，请重试。'
    });
  };

  const containerStyle = fillContainer ? styles.popupHost : [styles.inlineHost, { height }];

  return (
    <View collapsable={false} style={containerStyle} testID={testID ? `${testID}-container` : undefined}>
      <WebView
        key={`${site}:${provider}:${nonce}`}
        ref={webViewRef}
        testID={testID ?? `stage1-captcha-webview-${provider}`}
        source={source}
        originWhitelist={ALLOW_ALL_ORIGINS as unknown as string[]}
        androidNavigationAllowedOrigins={allowedOrigins}
        androidNavigationAllowedSubframeOrigins={allowedSubframeOrigins}
        androidBlockAllMainFrameNavigations={true}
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
        onError={handleWebViewError}
        onRenderProcessGone={handleRenderProcessGone}
        style={styles.webView}
        renderError={() => <View style={styles.errorPlaceholder} />}
      />
    </View>
  );
}
