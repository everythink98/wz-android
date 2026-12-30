import { useLayoutEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { AppWebView } from '@/ui/AppWebView';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import type { AccountHostStyles } from '../accountHostStyles';
import type { useNodeImageAuthController } from '../useNodeImageAuthController';

type MainFrame = {
  key?: string;
  url: string;
  phase: 'waiting' | 'failed-before-start' | 'started';
};

export function NodeImageAuthModal({
  userAgent,
  panel,
  onNavigation,
  styles,
  webViewBlockMessage
}: {
  panel: ReturnType<typeof useNodeImageAuthController>['panel'];
  onNavigation: (request: LoginNavigationRequest) => boolean;
  styles: AccountHostStyles;
  webViewBlockMessage: string;
  userAgent?: string;
}) {
  const document = panel.visible && !webViewBlockMessage ? panel.document : null;
  const documentKey = document?.key;
  const frame = useRef<MainFrame>({ key: documentKey, url: '', phase: 'waiting' });
  useLayoutEffect(() => {
    frame.current = { key: documentKey, url: '', phase: 'waiting' };
  }, [documentKey]);
  const activeFrame = () => {
    const current = frame.current;
    return documentKey && current.key === documentKey ? current : undefined;
  };
  return (
    <LoginWebViewModal
      visible={panel.visible}
      title="NodeImage 授权"
      loading={!webViewBlockMessage && panel.loading}
      loadingText="正在打开 NodeImage..."
      error={webViewBlockMessage || panel.error}
      onClose={panel.close}
    >
      {document ? (
        <>
          <AppWebView
            userAgent={userAgent || undefined}
            style={styles.webView}
            key={document.key}
            ref={panel.webViewRef}
            source={{ uri: document.url }}
            injectedJavaScript={document.injectedJavaScript}
            javaScriptCanOpenWindowsAutomatically={false}
            sharedCookiesEnabled
            thirdPartyCookiesEnabled
            setSupportMultipleWindows={false}
            onMainFrameLoadStart={({ nativeEvent }) => {
              const current = activeFrame();
              if (!current) return;
              const url = nativeEvent.url.split('#', 1)[0];
              const earlyFailure = current.phase === 'failed-before-start' && (!current.url || current.url === url);
              frame.current = { key: documentKey, url, phase: 'started' };
              if (!earlyFailure) panel.setLoading(true);
            }}
            onLoadEnd={({ nativeEvent }) => {
              const current = activeFrame();
              if (!current || (current.url && nativeEvent.url && current.url !== nativeEvent.url.split('#', 1)[0]))
                return;
              panel.setLoading(false);
            }}
            onMessage={panel.handleMessage}
            onError={(event) => {
              const current = activeFrame();
              if (!current) return;
              const url = event.nativeEvent.url?.split('#', 1)[0];
              if (url && current.url && current.url !== url) return;
              current.url = url || current.url;
              if (current.phase === 'waiting') current.phase = 'failed-before-start';
              panel.setLoading(false);
              panel.fail(`NodeImage 页面加载失败：${event.nativeEvent.description || '请检查网络后关闭重试。'}`);
            }}
            renderError={() => <View style={styles.webView} />}
            onRenderProcessGone={() => {
              if (!activeFrame()) return;
              panel.setLoading(false);
              panel.fail('NodeImage 授权页面已停止，请关闭后重试。');
            }}
            onShouldStartLoadWithRequest={onNavigation}
          />
          <View
            testID="nodeimage-auth-touch-shield"
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="auto"
            style={StyleSheet.absoluteFill}
            onStartShouldSetResponder={() => true}
          />
        </>
      ) : null}
    </LoginWebViewModal>
  );
}
