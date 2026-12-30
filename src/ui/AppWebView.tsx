import { createContext, useContext, type Ref } from 'react';
import { WebView, type WebViewProps } from 'react-native-webview';
import { sourceCatalog, type SessionSource } from '@/domain/forum/sourceCatalog';

// The Android proxy owns all HTTPS connections. This context only controls
// whether the account host can use its protected request-body bridge.
export const ManagedWebViewSession = createContext(false);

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
  const managed = useContext(ManagedWebViewSession);
  const mode = managed && intent ? requestMode(intent) : undefined;
  const navigation = intent && 'origins' in intent ? intent : undefined;
  return (
    <WebView
      {...props}
      incognito={false}
      androidAppRequestMode={mode}
      androidAppRequestOrigin={mode && intent && 'site' in intent ? sourceCatalog[intent.site].baseUrl : undefined}
      androidNavigationAllowedOrigins={navigation?.origins}
      androidBlockAllMainFrameNavigations={navigation?.locked}
    />
  );
}
