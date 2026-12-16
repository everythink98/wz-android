import { useRef, useState } from 'react';
import { View } from 'react-native';
import { WebView } from 'react-native-webview';
import { ReceiptText } from 'lucide-react-native';
import { storeDocumentOrigins, storeNavigation, StoreAccessError } from '@/sources/storeAuthorization';
import { LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import type { AccountHostStyles } from '../accountHostStyles';
import type { useStoreAccess } from '../useStoreAccess';

type Props = {
  panel: NonNullable<ReturnType<typeof useStoreAccess>['panel']>;
  styles: AccountHostStyles;
};

function withoutFragment(url: string) {
  return url.split('#', 1)[0];
}

export function StoreWebViewModal({ panel, styles }: Props) {
  const [loading, setLoading] = useState(true);
  const { document } = panel;
  const mainFrame = useRef({
    url: document.uri,
    historyUrl: withoutFragment(document.uri),
    retired: new Set<string>()
  });
  const start = (url: string) => {
    const frame = mainFrame.current;
    if (frame.url === url) return;
    if (loading) {
      frame.retired.add(withoutFragment(frame.url));
      frame.retired.add(frame.historyUrl);
    }
    frame.url = url;
    frame.historyUrl = withoutFragment(url);
    frame.retired.delete(frame.historyUrl);
  };
  const paying = document.kind === 'pay';
  const origins = storeDocumentOrigins(document);
  const failed = () =>
    panel.finish(
      new StoreAccessError(paying ? '收银台加载失败，请返回订单核对支付状态' : '授权页面未能完成，请重新连接')
    );
  const navigate = (url: string, committed = false) => {
    if (!panel.isCurrent()) return false;
    switch (storeNavigation(document, url)) {
      case 'allow':
        return true;
      case 'return':
        // Returning from the cash register says nothing about an order's status.
        panel.finish(paying ? undefined : url);
        return false;
      case 'block':
        if (committed) failed();
        return false;
    }
  };
  return (
    <LoginWebViewModal
      visible
      title={paying ? 'LDC 收银台' : '连接 LD 士多'}
      subtitle={paying ? '请核对收款方和金额，付款后返回查单' : '请在 Linux DO Connect 确认授权'}
      loading={loading}
      loadingText={paying ? '正在打开收银台…' : '正在打开授权页…'}
      onClose={() => panel.finish()}
      primaryAction={
        paying ? (
          <LoginWebViewAction icon={ReceiptText} label="返回查单" primary onPress={() => panel.finish()} />
        ) : undefined
      }
    >
      <WebView
        ref={panel.webViewRef}
        testID={paying ? 'store-payment-webview' : 'store-connect-webview'}
        style={styles.webView}
        source={{ uri: document.uri }}
        userAgent={panel.userAgent}
        javaScriptEnabled
        domStorageEnabled
        sharedCookiesEnabled
        thirdPartyCookiesEnabled={false}
        saveFormDataDisabled
        cacheMode="LOAD_NO_CACHE"
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        mixedContentMode="never"
        geolocationEnabled={false}
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        originWhitelist={['*']}
        androidNavigationAllowedOrigins={origins}
        androidNavigationAllowedSubframeOrigins={[
          new URL(document.uri).origin,
          'https://challenges.cloudflare.com',
          'about:blank',
          'about:srcdoc'
        ]}
        onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
          if (isTopFrame === false || !navigate(url)) return false;
          start(url);
          return true;
        }}
        onMainFrameLoadStart={({ nativeEvent }) => {
          if (navigate(nativeEvent.url, true)) start(nativeEvent.url);
        }}
        onLoadStart={({ nativeEvent: { url } }) => {
          const action = storeNavigation(document, url);
          if (action === 'return') navigate(url);
          // Android reports history.replaceState here without a new main-frame start.
          const frame = mainFrame.current;
          if (!loading || action !== 'allow' || new URL(url).origin !== new URL(frame.url).origin) return;
          const historyUrl = withoutFragment(url);
          if (!frame.retired.has(historyUrl)) frame.historyUrl = historyUrl;
        }}
        onLoadEnd={({ nativeEvent }) => {
          const { url } = nativeEvent;
          if ('code' in nativeEvent || !navigate(url) || !loading) return;
          const frame = mainFrame.current;
          if (url !== frame.url && withoutFragment(url) !== frame.historyUrl) return;
          frame.retired.clear();
          setLoading(false);
        }}
        onError={(event) => {
          const { url, description } = event.nativeEvent;
          if (url && url !== mainFrame.current.url && description === 'net::ERR_ABORTED') {
            event.preventDefault?.();
            return;
          }
          failed();
        }}
        onRenderProcessGone={failed}
        renderError={() => <View style={styles.webView} />}
      />
    </LoginWebViewModal>
  );
}
