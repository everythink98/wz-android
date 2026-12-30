import { useRef, useState, type RefObject } from 'react';
import { View } from 'react-native';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createAccountHostStyles } from '../accountHostStyles';
import { useWebViewDocumentMount } from './useWebViewDocumentMount';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { RefreshCw, ShieldCheck } from 'lucide-react-native';
import type { WebView } from 'react-native-webview';
import { AppWebView } from '@/ui/AppWebView';
import { LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT, LINUXDO_WEBVIEW_PROBE_SCRIPT } from '@/sources/loginWebViewScripts';
import {
  createLinuxDoVerificationDocument,
  LINUXDO_CHALLENGE_URL,
  LINUXDO_VERIFICATION_ORIGINS
} from './linuxDoVerificationDocument';
import { LINUXDO_URL, LINUXDO_CONNECT_HOME } from '@/domain/forum/sourceUrls';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { getCustomLoginSiteOrigin, getStage1AllowedSubframeOrigins } from '../customLoginScripts';
import { shouldOpenLoginWebViewUrl } from '../loginWebViewNavigation';
import { LoginWebViewAction, LoginWebViewSurface } from '@/ui/navigation/LoginWebViewModal';

type Target = SessionSite | 'connect';
const origins = {
  linuxdo: LINUXDO_VERIFICATION_ORIGINS,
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
  encryptedDns?: boolean;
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
  encryptedDns,
  commitUserAgent,
  activeDocumentRef,
  subtitle,
  actionLabel,
  blockMessage,
  onContinue,
  onClose
}: AccountVerificationPageProps) {
  const [revision, refresh] = useState(0);
  const localView = useRef<WebView>(null);
  const webView = activeDocumentRef ?? localView;
  const [phase, setPhase] = useState<'opening' | 'retrying' | 'ready' | 'failed'>('opening');
  const [cdk] = useState(() => (target === 'linuxdo' ? createLinuxDoVerificationDocument() : null));
  const [returned, setReturned] = useState(false);
  const challenge = !!cdk && !returned;
  const uri =
    target === 'linuxdo'
      ? challenge
        ? LINUXDO_CHALLENGE_URL
        : LINUXDO_URL + '/latest'
      : target === 'connect'
        ? LINUXDO_CONNECT_HOME
        : getCustomLoginSiteOrigin(target) + '/';
  const probe = encryptedDns ? LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT : LINUXDO_WEBVIEW_PROBE_SCRIPT;
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const { isCurrent, retire } = useWebViewDocumentMount(undefined, [target, revision, blockMessage].join(':'));
  const fail = () => {
    if (!isCurrent()) return;
    retire();
    setPhase('failed');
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
            retire();
            cdk?.reset();
            setReturned(false);
            setPhase('retrying');
            refresh((value) => value + 1);
          }}
        />
      }
    >
      {!blockMessage && (
        <AppWebView
          intent={{ purpose: 'verification', origins: origins[target] }}
          key={revision}
          testID="account-verification-webview"
          source={{ uri }}
          style={styles.webView}
          ref={webView}
          userAgent={userAgent || undefined}
          thirdPartyCookiesEnabled
          sharedCookiesEnabled
          javaScriptEnabled
          domStorageEnabled
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          originWhitelist={['*']}
          androidNavigationAllowedSubframeOrigins={[...origins[target], ...challengeFrames]}
          onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
            if (isTopFrame !== false) return allowsDocument(target, url);
            return (
              url === 'about:blank' ||
              url === 'about:srcdoc' ||
              shouldOpenLoginWebViewUrl(url, [...origins[target], 'https://challenges.cloudflare.com'])
            );
          }}
          onMainFrameLoadStart={
            challenge
              ? () => {
                  if (isCurrent()) cdk.mainFrameStarted();
                }
              : undefined
          }
          onLoadStart={({ nativeEvent: { url, loading } }) => {
            if (challenge && isCurrent()) cdk.started(url, loading, true);
          }}
          injectedJavaScript={challenge ? probe : commitUserAgent && !userAgent ? uaScript : undefined}
          onMessage={({ nativeEvent: { url, data } }) => {
            if (!isCurrent()) return;
            if (challenge) {
              if (cdk.challengeMessage(data, url, 'cdk', webView.current) === 'returned') {
                setReturned(true);
                setPhase('opening');
              }
              return;
            }
            if (userAgent || !commitUserAgent || !allowsDocument(target, url)) return;
            try {
              const message = JSON.parse(data);
              if (message?.type !== 'verification-agent') return;
              const reported = message.value;
              if (typeof reported !== 'string' || reported.length > 1024) return;
              const agent = sanitizeWebViewUserAgent(reported);
              if (agent && agent !== userAgent) commitUserAgent(agent);
            } catch {
              // Other page messages do not report a browser identity.
            }
          }}
          onHttpError={({ nativeEvent: { url, statusCode, hasCfMitigatedChallenge } }) => {
            if (challenge && isCurrent()) cdk.httpFailed(url, statusCode);
            if (statusCode >= 400 && statusCode !== 403 && !hasCfMitigatedChallenge && allowsDocument(target, url))
              fail();
          }}
          onLoadEnd={({ nativeEvent }) => {
            if (!isCurrent()) return;
            if (challenge) cdk.finished(nativeEvent.url, 'code' in nativeEvent);
            setPhase('ready');
          }}
          onError={fail}
          onRenderProcessGone={fail}
          renderError={() => <View style={styles.webView} />}
        />
      )}
    </LoginWebViewSurface>
  );
}
