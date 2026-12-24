import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { AppState } from 'react-native';
import type { WebView, WebViewMessageEvent, WebViewProps } from 'react-native-webview';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { shouldOpenLinuxDoLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import {
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT,
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_WEBVIEW_PROBE_SCRIPT
} from '@/platform/network/loginWebViewScripts';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import type { LinuxDoForumDocumentEvent, LinuxDoVerificationPageEvent } from '../useVerificationController';
import type { LoginFormMessageHandler } from '../credentialFillSession';
import { useLoginFormProbe } from './useLoginFormProbe';
import { useWebViewLoadDeadline } from './useWebViewLoadDeadline';
import {
  createLinuxDoVerificationDocument,
  LINUXDO_CHALLENGE_URL as CHALLENGE_URL
} from './linuxDoVerificationDocument';

const FORUM_URL = LINUXDO_URL + '/latest';
const GITHUB_AUTH_URL = LINUXDO_URL + '/auth/github';
type Entry = 'account' | 'verification' | 'challenge' | 'returning';

function isForumDocument(url: string) {
  return url === LINUXDO_URL || url.startsWith(LINUXDO_URL + '/');
}

function verificationPage(url: string): LinuxDoVerificationPageEvent['verificationPage'] {
  try {
    const { origin, pathname } = new URL(url);
    if (origin === 'https://cdk.linux.do') return pathname === '/login' ? 'alternate-login' : 'alternate';
    if (origin === LINUXDO_URL) {
      if (pathname === '/challenge') return 'challenge';
      return pathname === '/login' || pathname.startsWith('/auth/github') ? 'login' : 'forum';
    }
  } catch {
    // Classify only; raw navigation URLs never enter diagnostics.
  }
  return 'other';
}

export type LinuxDoVerificationPageProps = {
  appActive?: boolean;
  encryptedDns?: boolean;
  credentialAttempt: number;
  githubAuthMode?: boolean;
  loginFormMode: boolean;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  loadingLinuxDoPage: boolean;
  mountLinuxDoWebView: boolean;
  showLinuxDoPanel: boolean;
  webViewBlockMessage: string;
  handleLinuxDoNavigation: (request: LoginNavigationRequest) => boolean;
  handleLinuxDoOAuthNavigation?: (request: LoginNavigationRequest) => boolean;
  onCheckLinuxDoCookie: () => void;
  onHandleLinuxDoMessage: (event: WebViewMessageEvent, webViewKey?: number) => void;
  onLoginFormMessage: LoginFormMessageHandler;
  onLoginFormDocumentRetired?: (attempt: number) => void;
  onResetLinuxDoWebView: () => void;
  onRetryRecovery?: () => void;
  onSetLinuxDoWebViewError: (
    value: string,
    webViewKey?: number,
    credentialAttempt?: number,
    recoverableHttpStatus?: 429
  ) => void;
  onSetLoadingLinuxDoPage: (value: boolean, webViewKey?: number) => void;
  onVerificationPageEvent?: (event: LinuxDoVerificationPageEvent, webViewKey: number) => void;
  onForumDocument?: (webViewKey: number, event: LinuxDoForumDocumentEvent) => void;
  onDocumentNavigation?: (webViewKey: number, nextUrl?: string) => void;
};

export function useLinuxDoVerificationPage({
  appActive,
  encryptedDns = false,
  dedicated,
  mountLinuxDoWebView,
  webViewBlockMessage,
  web,
  credentialAttempt,
  githubAuthMode = false,
  loginFormMode,
  linuxDoWebViewKey: key,
  linuxDoWebViewRef,
  loadingLinuxDoPage,
  showLinuxDoPanel: visible,
  handleLinuxDoNavigation,
  handleLinuxDoOAuthNavigation,
  onCheckLinuxDoCookie,
  onHandleLinuxDoMessage,
  onLoginFormMessage,
  onLoginFormDocumentRetired,
  onResetLinuxDoWebView,
  onRetryRecovery,
  onSetLinuxDoWebViewError,
  onSetLoadingLinuxDoPage,
  onVerificationPageEvent,
  onForumDocument,
  onDocumentNavigation
}: LinuxDoVerificationPageProps & { dedicated: boolean; web: boolean }) {
  // The panel outlives individual WebViews. Resolve the default entry with the network in effect at mount.
  const [entry, setEntry] = useState<Entry>(dedicated ? 'verification' : 'account');
  const account = loginFormMode || githubAuthMode;
  const stage = account ? 'account' : entry === 'verification' ? (encryptedDns ? 'forum' : 'challenge') : entry;
  const [document] = useState(createLinuxDoVerificationDocument);
  const [renderer, setRenderer] = useState<'usable' | 'slow' | 'remount-required'>('usable');
  const needsRemount = renderer === 'remount-required';
  const [observedAppActive, setObservedAppActive] = useState(() => AppState.currentState === 'active');
  const effectiveAppActive = appActive ?? observedAppActive;
  // A network block can unmount the WebView and later reuse the same key.
  const mounted = mountLinuxDoWebView && !webViewBlockMessage;
  const active = visible && web && mounted && !needsRemount;
  const blocked = visible && web && mountLinuxDoWebView && !!webViewBlockMessage;
  const openingForum = visible && web && stage === 'forum';
  const mount = useMemo(() => (active ? { key } : null), [active, key]);
  const currentMount = useRef(mount);
  const loadingRef = useRef(loadingLinuxDoPage);
  useCommitRefValue(loadingRef, loadingLinuxDoPage);
  const lastProbeUrl = useRef('');
  const isCurrent = () => mount !== null && currentMount.current === mount;
  const form = useLoginFormProbe({
    adapter: LOGIN_FORM_ADAPTERS.linuxdo,
    enabled: active && loginFormMode && !githubAuthMode,
    webViewKey: key,
    webViewRef: linuxDoWebViewRef,
    onRetired: onLoginFormDocumentRetired
  });
  const record = (
    action: LinuxDoVerificationPageEvent['verificationAction'],
    url: string,
    fields: Partial<LinuxDoVerificationPageEvent> = {}
  ) =>
    onVerificationPageEvent?.({ ...fields, verificationAction: action, verificationPage: verificationPage(url) }, key);

  useEffect(() => {
    if (!githubAuthMode || !visible || appActive !== undefined) return;
    setObservedAppActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', (nextState) => {
      setObservedAppActive(nextState === 'active');
    });
    return () => subscription.remove();
  }, [appActive, githubAuthMode, visible]);

  useLayoutEffect(() => {
    currentMount.current = mount;
    // Retire blocked documents without interrupting intentional cookie handoffs.
    if (blocked) onDocumentNavigation?.(key);
    // Android can wait for DNS before reporting the initial navigation.
    else if (openingForum) onForumDocument?.(key, 'navigation');
    return () => {
      currentMount.current = null;
    };
  }, [blocked, key, mount, onDocumentNavigation, onForumDocument, openingForum]);

  useLayoutEffect(() => {
    lastProbeUrl.current = '';
    document.reset();
    setRenderer('usable');
    if (!visible || account) setEntry(dedicated ? 'verification' : 'account');
  }, [account, dedicated, document, key, mounted, visible, web]);

  // Both CDK and the forum can wait on DoH and ECH before WebView reports progress.
  const dohVerification = encryptedDns && stage !== 'account';
  const waitForForum = dohVerification && stage !== 'challenge';
  const updateDeadline = useWebViewLoadDeadline({
    enabled: active && (!githubAuthMode || effectiveAppActive),
    loading: loadingLinuxDoPage,
    timeoutMs: dohVerification ? 30_000 : undefined,
    webViewKey: key,
    onTimeout: () => {
      if (waitForForum) {
        setRenderer('slow');
        return;
      }
      failForRemount('load-timeout', document.documentUrl, 'timeout', '页面打开超时，请检查网络后重新打开。');
    }
  });
  const setLoading = (value: boolean) => {
    loadingRef.current = value;
    if (!value) setRenderer((current) => (current === 'slow' ? 'usable' : current));
    updateDeadline(key, value);
    onSetLoadingLinuxDoPage(value, key);
  };
  const failForRemount = (
    action: LinuxDoVerificationPageEvent['verificationAction'],
    url: string,
    reason: LinuxDoVerificationPageEvent['reason'],
    error: string
  ) => {
    record(action, url, { reason, hasLoadError: true });
    currentMount.current = null;
    setRenderer('remount-required');
    setLoading(false);
    onSetLinuxDoWebViewError(error, key, credentialAttempt);
  };
  const restart = (next: Entry) => {
    lastProbeUrl.current = '';
    updateDeadline(key, false);
    form.retire();
    setEntry(next);
    onResetLinuxDoWebView();
  };
  const showHttpFailure = (statusCode: number, url: string) => {
    // A 403 may be the interactive challenge itself; keep the site's page usable.
    if (statusCode === 429 && (stage === 'returning' || isForumDocument(url))) {
      form.retire();
      onSetLinuxDoWebViewError('原站暂时限制请求频率（HTTP 429），请稍后检测。', key, credentialAttempt, 429);
    } else if (statusCode !== 403) {
      form.retire();
      onSetLinuxDoWebViewError(`页面返回 HTTP ${statusCode}，可以重新打开后再试。`, key, credentialAttempt);
    }
  };

  const probeScript = dohVerification ? LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT : LINUXDO_WEBVIEW_PROBE_SCRIPT;
  const webViewProps = {
    androidUseAppRequestHandler: stage !== 'account',
    injectedJavaScriptBeforeContentLoaded: LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
    injectedJavaScript: stage === 'challenge' ? probeScript : undefined,
    source: {
      uri: githubAuthMode
        ? GITHUB_AUTH_URL
        : loginFormMode
          ? LOGIN_FORM_ADAPTERS.linuxdo.loginUrl
          : stage === 'challenge'
            ? CHALLENGE_URL
            : FORUM_URL
    },
    onShouldStartLoadWithRequest: (request) => {
      if (!isCurrent()) return false;
      const allowGitHubOAuth =
        githubAuthMode &&
        !dedicated &&
        stage === 'account' &&
        shouldOpenLinuxDoLoginWebViewUrl(request.url, 'github-oauth') &&
        !shouldOpenLinuxDoLoginWebViewUrl(request.url, 'default');
      const allowed =
        githubAuthMode && handleLinuxDoOAuthNavigation
          ? handleLinuxDoOAuthNavigation(request)
          : allowGitHubOAuth || handleLinuxDoNavigation(request);
      if (allowed && request.isTopFrame !== false) {
        form.retire();
        onDocumentNavigation?.(key, request.url);
        if (isForumDocument(request.url)) onForumDocument?.(key, 'navigation');
      }
      return allowed;
    },
    onMainFrameLoadStart: () => {
      if (!isCurrent()) return;
      document.mainFrameStarted();
      lastProbeUrl.current = '';
      form.retire();
    },
    onLoadProgress: (event) => {
      if (isCurrent() && loadingRef.current && event.nativeEvent.progress >= 0.8) setLoading(false);
    },
    onLoadStart: (event) => {
      if (!isCurrent()) return;
      const url = event?.nativeEvent.url || '';
      const isLoading = event?.nativeEvent.loading !== false;
      if (isLoading || (url && url.split('#', 1)[0] !== lastProbeUrl.current)) lastProbeUrl.current = '';
      if (isForumDocument(url)) onForumDocument?.(key, 'navigation');
      const started = document.started(url, isLoading, stage === 'challenge');
      if (started.logChallengeEntry) record('challenge-open', CHALLENGE_URL);
      record('load-start', url);
      if (started.httpStatus !== undefined) showHttpFailure(started.httpStatus, url);
      else if (!started.hasLoadError) onSetLinuxDoWebViewError('', key, credentialAttempt);
      setLoading(isLoading && !started.hasLoadError);
    },
    onLoadEnd: (event) => {
      if (!isCurrent()) return;
      const url = event.nativeEvent.url || document.documentUrl;
      const syntheticError = 'code' in event.nativeEvent;
      const { hasLoadError, httpStatus } = document.finished(url, syntheticError);
      record('load-end', url, { hasLoadError });
      setLoading(false);
      if (httpStatus !== undefined) showHttpFailure(httpStatus, url);
      else if (!hasLoadError) onSetLinuxDoWebViewError('', key, credentialAttempt);
      // CDK relies on native success-only injection, not Android's synthetic error finish.
      if (stage === 'challenge') return;
      if (!syntheticError && isForumDocument(url)) {
        const normalizedUrl = url.split('#', 1)[0];
        if (lastProbeUrl.current !== normalizedUrl) {
          lastProbeUrl.current = normalizedUrl;
          linuxDoWebViewRef.current?.injectJavaScript(probeScript);
        }
      }
      if (!hasLoadError) form.probe(url, credentialAttempt);
    },
    onMessage: (event) => {
      if (!isCurrent()) return;
      const url = event.nativeEvent.url || '';
      const result =
        isForumDocument(document.documentUrl) && isForumDocument(url)
          ? 'unrelated'
          : document.challengeMessage(event.nativeEvent.data, url, stage === 'challenge');
      if (result === 'returned') {
        record('return-to-forum', CHALLENGE_URL + 'login');
        onForumDocument?.(key, 'challenge-return');
        setEntry('returning');
        setLoading(true);
        return;
      }
      if (result === 'ignored-first') record('message-ignored', url);
      if (result !== 'unrelated') return;
      if (!onLoginFormMessage(event, form.currentDocument())) onHandleLinuxDoMessage(event, key);
    },
    onError: (event) => {
      if (!isCurrent()) return;
      form.retire();
      const url = event.nativeEvent.url || document.documentUrl;
      const description = event.nativeEvent.description ?? '';
      const reason = /ERR_(?:NAME_NOT_RESOLVED|DNS_)/.test(description)
        ? 'dns_error'
        : /ERR_(?:SSL_|CERT_)/.test(description)
          ? 'tls_error'
          : 'network_error';
      failForRemount(
        'load-error',
        url,
        reason,
        /\bERR_CONNECTION_(?:CLOSED|RESET)\b/.test(description)
          ? '网页连接已关闭。请重新打开，如果仍然失败，请切换网络后再试。'
          : '页面加载失败，请检查网络后重新打开。'
      );
    },
    onHttpError: (event) => {
      if (!isCurrent()) return;
      const { url, statusCode } = event.nativeEvent;
      record('http-error', url, {
        status: statusCode,
        hasLoadError: true,
        isDocumentUrlMatch: document.documentUrl === url
      });
      if (!document.httpFailed(url, statusCode)) return;
      setLoading(false);
      showHttpFailure(statusCode, url);
    },
    onRenderProcessGone: () => {
      if (!isCurrent()) return;
      form.retire();
      failForRemount('renderer-gone', document.documentUrl, 'renderer_gone', '验证页面已停止，请重新打开。');
    }
  } satisfies WebViewProps;
  const check = () => {
    // The user can request verification while subresources are still loading.
    // Keep load-end injection armed in case the document wasn't ready yet.
    if (waitForForum && isCurrent() && !lastProbeUrl.current && isForumDocument(document.documentUrl)) {
      linuxDoWebViewRef.current?.injectJavaScript(probeScript);
    }
    onCheckLinuxDoCookie();
  };
  return {
    active,
    check,
    stage,
    needsRemount,
    slow: waitForForum && renderer === 'slow',
    openWebsite: () => restart('verification'),
    openAlternate: () => {
      record('alternate-manual', CHALLENGE_URL);
      restart('challenge');
    },
    refresh: () => restart(entry === 'returning' ? 'challenge' : entry),
    retryRecovery: () => {
      setEntry('verification');
      onRetryRecovery?.();
    },
    webViewProps
  };
}
