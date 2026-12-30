import { useRef, useState } from 'react';
import { View } from 'react-native';
import { AppWebView } from '@/ui/AppWebView';
import { ReceiptText } from 'lucide-react-native';
import { storeDocumentOrigins, storeNavigation, StoreAccessError } from '@/sources/storeAuthorization';
import { LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import { connectFailure, isConnectApproval } from './connectNavigation';
import type { AccountHostStyles } from '../accountHostStyles';
import type { useStoreAccess } from '../useStoreAccess';

type Props = {
  panel: NonNullable<ReturnType<typeof useStoreAccess>['panel']>;
  styles: AccountHostStyles;
};

type StoreFrame = {
  url: string;
  pending: { historyUrl: string; retired: Set<string> } | null;
  deferredHttpError?: { url: string; message: string };
};

function withoutFragment(url: string) {
  return url.split('#', 1)[0];
}

export function StoreWebViewModal({ panel, styles }: Props) {
  const [phase, setPhase] = useState<'opening' | 'approving' | 'ready'>('opening');
  const loading = phase !== 'ready';
  const { document } = panel;
  const mainFrame = useRef<StoreFrame>({
    url: document.uri,
    pending: { historyUrl: withoutFragment(document.uri), retired: new Set() }
  });
  const start = (url: string) => {
    const frame = mainFrame.current;
    if (frame.pending && frame.url === url) return;
    const retired = frame.pending?.retired ?? new Set<string>();
    if (frame.pending) {
      retired.add(withoutFragment(frame.url));
      retired.add(frame.pending.historyUrl);
    }
    if (document.kind === 'connect' && isConnectApproval(new URL(url).href)) setPhase('approving');
    frame.url = url;
    frame.pending = { historyUrl: withoutFragment(url), retired };
    retired.delete(frame.pending.historyUrl);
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
      loadingText={paying ? '正在打开收银台…' : phase === 'approving' ? '正在等待授权结果…' : '正在打开授权页…'}
      onClose={() => panel.finish()}
      primaryAction={
        paying ? (
          <LoginWebViewAction icon={ReceiptText} label="返回查单" primary onPress={() => panel.finish()} />
        ) : undefined
      }
    >
      <AppWebView
        intent={{ purpose: 'navigation', origins }}
        ref={panel.webViewRef}
        testID={paying ? 'store-payment-webview' : 'store-connect-webview'}
        style={styles.webView}
        pointerEvents={phase === 'approving' ? 'none' : 'auto'}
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
        androidNavigationAllowedSubframeOrigins={[
          new URL(document.uri).origin,
          'https://challenges.cloudflare.com',
          'about:blank',
          'about:srcdoc'
        ]}
        onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
          if (isTopFrame === false || !navigate(url)) return false;
          if (document.kind === 'connect' && isConnectApproval(new URL(url).href)) {
            const current = new URL(mainFrame.current.url);
            // The approved API callback still has to redirect to the store before this handoff ends.
            if (isConnectApproval(current.href) || current.origin + current.pathname === document.callback)
              return false;
          }
          mainFrame.current.deferredHttpError = undefined;
          start(url);
          return true;
        }}
        onMainFrameLoadStart={({ nativeEvent }) => {
          if (!navigate(nativeEvent.url, true)) return;
          const deferred = mainFrame.current.deferredHttpError;
          mainFrame.current.deferredHttpError = undefined;
          if (deferred && deferred.url === withoutFragment(nativeEvent.url)) {
            panel.finish(new StoreAccessError(deferred.message));
            return;
          }
          start(nativeEvent.url);
        }}
        onLoadStart={({ nativeEvent: { url } }) => {
          const action = storeNavigation(document, url);
          if (action === 'return') navigate(url);
          // Android reports history.replaceState here without a new main-frame start.
          const frame = mainFrame.current;
          if (!frame.pending || action !== 'allow' || new URL(url).origin !== new URL(frame.url).origin) return;
          const historyUrl = withoutFragment(url);
          if (!frame.pending.retired.has(historyUrl)) frame.pending.historyUrl = historyUrl;
        }}
        onLoadEnd={({ nativeEvent }) => {
          const { url } = nativeEvent;
          if ('code' in nativeEvent || !navigate(url)) return;
          const frame = mainFrame.current;
          if (!frame.pending || (url !== frame.url && withoutFragment(url) !== frame.pending.historyUrl)) return;
          frame.pending = null;
          setPhase('ready');
        }}
        onHttpError={({ nativeEvent: { url, statusCode } }) => {
          if (paying || !panel.isCurrent()) return;
          const failure = connectFailure(url, statusCode);
          if (!failure) return;
          const frame = mainFrame.current;
          const target = withoutFragment(url);
          if (frame.pending && target === withoutFragment(frame.url)) {
            panel.finish(new StoreAccessError(failure.message));
            return;
          }
          // Android can report a POST or redirect error before its main-frame start, without a navigation request.
          if (!frame.pending?.retired.has(target)) frame.deferredHttpError = { url: target, message: failure.message };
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
