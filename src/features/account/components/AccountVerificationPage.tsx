import { useState, type RefObject } from 'react';
import { View } from 'react-native';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createAccountHostStyles } from '../accountHostStyles';
import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { RefreshCw, ShieldCheck } from 'lucide-react-native';
import { WebView } from 'react-native-webview';
import { LINUXDO_CONNECT_HOME } from '@/domain/forum/sourceUrls';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { getCustomLoginSiteOrigin, getStage1AllowedSubframeOrigins } from '@/platform/network/customLoginScripts';
import { shouldOpenLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import { LoginWebViewAction, LoginWebViewSurface } from '@/ui/navigation/LoginWebViewModal';

type Target = SessionSite | 'connect';
const origins = {
  linuxdo: ['https://linux.do', 'https://cdk.linux.do'],
  connect: [new URL(LINUXDO_CONNECT_HOME).origin],
  nodeseek: ['https://www.nodeseek.com', 'https://nodeseek.com'],
  yaohuo: ['https://www.yaohuo.me', 'https://yaohuo.me']
};
const challengeFrames = getStage1AllowedSubframeOrigins('turnstile');
const uaScript =
  "if (window === window.top) window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'verification-agent', value: navigator.userAgent })); true;";

function allowsDocument(target: Target, url: string) {
  if (!shouldOpenLoginWebViewUrl(url, origins[target])) return false;
  const { hostname, pathname } = new URL(url);
  if (pathname === '/' || pathname.startsWith('/cdn-cgi/')) return true;
  if (target === 'linuxdo')
    return /^\/(latest|challenge)\/?$/.test(pathname) || (hostname === 'cdk.linux.do' && pathname === '/login');
  return target === 'yaohuo' && pathname.toLowerCase() === '/wapindex.aspx';
}

export type VerificationBrowser = {
  userAgent?: string;
  commitUserAgent?: (value: string) => void;
  activeDocumentRef?: RefObject<WebView | null>;
};
export type AccountVerificationPageProps = VerificationBrowser & {
  target: Target;
  subtitle: string;
  actionLabel: string;
  blockMessage?: string;
  onContinue: () => void;
  onClose: () => void;
};

// A verification document may only visit the selected home page and challenge resources.
// It never receives the login form, a submission script or credentials.
export function AccountVerificationPage(props: AccountVerificationPageProps) {
  return <VerificationDocument key={props.target + (props.blockMessage ? ':blocked' : ':open')} {...props} />;
}

function VerificationDocument({
  target,
  userAgent,
  commitUserAgent,
  activeDocumentRef,
  subtitle,
  actionLabel,
  blockMessage,
  onContinue,
  onClose
}: AccountVerificationPageProps) {
  const [revision, refresh] = useState(0);
  const [phase, setPhase] = useState<'opening' | 'retrying' | 'ready' | 'failed'>('opening');
  const uri = target === 'connect' ? LINUXDO_CONNECT_HOME : getCustomLoginSiteOrigin(target) + '/';
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const isCurrent = useWebViewDocumentMount(undefined, [target, revision, blockMessage].join(':'));
  const fail = () => {
    if (isCurrent()) setPhase('failed');
  };
  const label = target === 'connect' ? 'Connect' : sourceCatalog[target].label;
  return (
    <LoginWebViewSurface
      title={label + ' 网站验证'}
      subtitle={subtitle}
      loading={!blockMessage && (phase === 'opening' || phase === 'retrying')}
      showContentWhileLoading
      loadingText="正在打开验证页面…"
      error={blockMessage || (phase === 'failed' ? '验证页面加载失败，请刷新后重试。' : '')}
      onClose={onClose}
      closeTestID="account-verification-close"
      primaryAction={
        <LoginWebViewAction
          testID="account-verification-continue"
          icon={ShieldCheck}
          primary
          label={actionLabel}
          disabled={!!blockMessage || phase === 'failed' || phase === 'retrying'}
          onPress={onContinue}
        />
      }
      refreshAction={
        <LoginWebViewAction
          icon={RefreshCw}
          label="刷新页面"
          displayLabel=""
          disabled={!!blockMessage}
          onPress={() => {
            setPhase('retrying');
            refresh((value) => value + 1);
          }}
        />
      }
    >
      {!blockMessage && (
        <WebView
          key={revision}
          testID="account-verification-webview"
          androidUseAppRequestHandler={target === 'linuxdo'}
          source={{ uri }}
          style={styles.webView}
          ref={activeDocumentRef}
          userAgent={userAgent || undefined}
          thirdPartyCookiesEnabled
          sharedCookiesEnabled
          javaScriptEnabled
          domStorageEnabled
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          originWhitelist={['*']}
          androidNavigationAllowedOrigins={origins[target]}
          androidNavigationAllowedSubframeOrigins={[...origins[target], ...challengeFrames]}
          onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
            if (isTopFrame !== false) return allowsDocument(target, url);
            return (
              url === 'about:blank' ||
              url === 'about:srcdoc' ||
              shouldOpenLoginWebViewUrl(url, [...origins[target], 'https://challenges.cloudflare.com'])
            );
          }}
          injectedJavaScript={commitUserAgent && !userAgent ? uaScript : undefined}
          onMessage={({ nativeEvent: { url, data } }) => {
            if (userAgent || !commitUserAgent || !isCurrent() || !allowsDocument(target, url)) return;
            try {
              const message = JSON.parse(data);
              if (
                message?.type !== 'verification-agent' ||
                typeof message.value !== 'string' ||
                message.value.length > 1024
              )
                return;
              const agent = sanitizeWebViewUserAgent(message.value);
              if (agent) commitUserAgent(agent);
            } catch {
              // Other page messages do not report a browser identity.
            }
          }}
          onHttpError={({ nativeEvent: { url, statusCode, hasCfMitigatedChallenge } }) => {
            if (statusCode >= 400 && statusCode !== 403 && !hasCfMitigatedChallenge && allowsDocument(target, url))
              fail();
          }}
          onLoadEnd={() => {
            // WebView also emits load-end after a main-document HTTP failure.
            if (isCurrent()) setPhase((current) => (current === 'failed' ? current : 'ready'));
          }}
          onError={fail}
          onRenderProcessGone={fail}
          renderError={() => <View style={styles.webView} />}
        />
      )}
    </LoginWebViewSurface>
  );
}
