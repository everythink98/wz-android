import { createContext, useContext, type Ref } from 'react';
import { WebView, type WebViewProps } from 'react-native-webview';
import { sourceCatalog, type SessionSource } from '@/domain/forum/sourceCatalog';

// The Android proxy owns all HTTPS connections. This context only controls
// whether the account host can use its protected request-body bridge.
const Session = createContext(false);
export const ManagedWebViewSession = Session.Provider;

export function useManagedWebViewSession() {
  return useContext(Session);
}

type Intent =
  | { purpose: 'login'; site: SessionSource }
  | { purpose: 'read'; site: SessionSource }
  | { purpose: 'navigation'; origins: readonly string[]; locked?: boolean }
  | { purpose: 'verification' | 'session'; origins: readonly string[]; locked?: false }
  | { purpose: 'credentials' | 'logout'; origins: readonly [string]; locked: true };

type Props = Omit<
  WebViewProps,
  | 'androidAppRequestMode'
  | 'androidAppRequestOrigin'
  | 'incognito'
  | 'androidBlockAllMainFrameNavigations'
  | 'androidNavigationAllowedOrigins'
> & {
  ref?: Ref<WebView>;
  intent?: Intent;
};

function requestMode(task: Intent): WebViewProps['androidAppRequestMode'] {
  switch (task.purpose) {
    case 'login':
    case 'verification':
    case 'session':
      return 'document';
    case 'read':
      return 'read';
    case 'credentials':
      return 'submit';
    case 'logout':
      return 'logout';
    default:
      return undefined;
  }
}

export function AppWebView({ intent, ...props }: Props) {
  const managed = useManagedWebViewSession();
  const mode = managed && intent ? requestMode(intent) : undefined;
  const navigation = intent && 'origins' in intent ? intent : undefined;
  // WebView reuses this event for onLoadEnd, cancellation and the error page.
  const onNavigationError: WebViewProps['onError'] = (event) => {
    if (event.nativeEvent.domain === 'RNCWebViewMainFrameRejected') {
      delete event.nativeEvent.domain;
      event.nativeEvent.description = '无法在应用内确认此验证页面，请重试或打开官网。';
    }
    props.onError?.(event);
  };
  return (
    <WebView
      {...props}
      incognito={false}
      onError={navigation ? onNavigationError : props.onError}
      androidAppRequestMode={mode}
      androidAppRequestOrigin={mode && intent && 'site' in intent ? sourceCatalog[intent.site].baseUrl : undefined}
      androidNavigationAllowedOrigins={navigation?.origins}
      androidBlockAllMainFrameNavigations={navigation?.locked}
    />
  );
}
