import type { CredentialSite } from '@/domain/session/sessionContracts';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import type { CredentialFillTraceState } from './credentialDiagnostics';

export type LoginFormMessageHandler = (
  event: WebViewMessageEvent,
  readDocument: () => Pick<WebView, 'injectJavaScript'> | null
) => boolean;
type Fill = CredentialFillTraceState & { phase: 'probing' | 'reading-web' | 'injected' | 'reading-native' };
type Intent = Fill | { phase: 'preparing-native'; site: CredentialSite };

export function createCredentialFillSession() {
  let nextAttempt = 0;
  let current: Intent | undefined;
  return {
    get current() {
      return current;
    },
    get active() {
      return current && current.phase !== 'preparing-native' ? current : undefined;
    },
    get snapshot() {
      const web =
        current && current.phase !== 'preparing-native' && current.phase !== 'reading-native' ? current : null;
      const native = current?.phase === 'reading-native' ? current.site : null;
      return {
        credentialFillAttempt: web && { site: web.site, attempt: web.attempt },
        pendingCredentialFillSite: current?.site ?? null,
        nativeFillPendingSite: native
      };
    },
    prepare(site: CredentialSite) {
      current = { site, phase: 'preparing-native' };
    },
    begin(site: CredentialSite, trace: Fill['trace'], phase: 'probing' | 'reading-native'): Fill {
      current = { site, trace, phase, attempt: ++nextAttempt };
      return current;
    },
    close() {
      current = undefined;
    }
  };
}
