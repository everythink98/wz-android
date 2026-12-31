import type { LinuxDoVerificationEntry } from '../linuxDoOperation';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { WebView, WebViewMessageEvent, WebViewProps } from 'react-native-webview';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { LOGIN_FORM_ADAPTERS } from '../loginFormAdapters';
import {
  LINUXDO_DOH_CHALLENGE_START_SCRIPT,
  LINUXDO_DOH_FORUM_START_SCRIPT,
  LINUXDO_DOH_VERIFICATION_PROBE_SCRIPT,
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  LINUXDO_WEBVIEW_PROBE_SCRIPT
} from '@/sources/loginWebViewScripts';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import type { LinuxDoForumDocumentEvent, LinuxDoVerificationPageEvent } from '../useVerificationController';
import type { LoginFormMessageHandler } from '../credentialFillSession';
import { useLoginFormProbe } from './useLoginFormProbe';
import { useWebViewLoadDeadline } from './useWebViewLoadDeadline';
import { useLinuxDoPageLifecycle } from './useLinuxDoPageLifecycle';
import {
  createLinuxDoVerificationDocument,
  isMainChallenge,
  LINUXDO_MAIN_CHALLENGE_URL,
  LINUXDO_CHALLENGE_URL as CHALLENGE_URL
} from './linuxDoVerificationDocument';

const FORUM_URL = LINUXDO_URL + '/latest';
type Entry = 'account' | 'challenge' | 'returning';

function isForumDocument(url: string) {
  return url === LINUXDO_URL || (url.startsWith(LINUXDO_URL + '/') && !isMainChallenge(url));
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
  encryptedDns?: boolean;
  credentialAttempt: number;
  loginFormMode: boolean;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  loadingLinuxDoPage: boolean;
  mountLinuxDoWebView: boolean;
  showLinuxDoPanel: boolean;
  isCurrentLinuxDoPage: () => boolean;
  webViewBlockMessage: string;
  handleLinuxDoNavigation: (request: LoginNavigationRequest) => boolean;
  onCheckLinuxDoCookie: () => void;
  onHandleLinuxDoMessage: (event: WebViewMessageEvent, webViewKey?: number) => void;
  onLoginFormMessage: LoginFormMessageHandler;
  onLoginFormDocumentRetired?: (attempt: number) => void;
  onResetLinuxDoWebView: (entry?: LinuxDoVerificationEntry) => void;
  onRetryRecovery?: (entry?: LinuxDoVerificationEntry) => void;
  onSetLinuxDoWebViewError: (
    value: string,
    webViewKey: number,
    credentialAttempt?: number,
    recoverableHttpStatus?: 429
  ) => void;
  onSetLoadingLinuxDoPage: (value: boolean, webViewKey?: number) => void;
  onVerificationPageEvent?: (event: LinuxDoVerificationPageEvent, webViewKey: number) => void;
  onForumDocument?: (webViewKey: number, event: LinuxDoForumDocumentEvent) => void;
  onDocumentNavigation?: (webViewKey: number, nextUrl?: string) => void;
};

export function useLinuxDoVerificationPage({
  encryptedDns = false,
  verificationEntry = 'cdk',
  dedicated,
  mountLinuxDoWebView,
  webViewBlockMessage,
  web,
  credentialAttempt,
  loginFormMode,
  linuxDoWebViewKey: key,
  linuxDoWebViewRef,
  loadingLinuxDoPage,
  showLinuxDoPanel: visible,
  isCurrentLinuxDoPage,
  handleLinuxDoNavigation,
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
}: LinuxDoVerificationPageProps & { dedicated: boolean; web: boolean; verificationEntry?: LinuxDoVerificationEntry }) {
  const [entry, setEntry] = useState<Entry>(dedicated ? 'challenge' : 'account');
  const stage = loginFormMode ? 'account' : entry;
  const mainSite = verificationEntry === 'main';
  const mainChallenge = stage === 'challenge' && mainSite;
  const challengeUrl = mainSite ? LINUXDO_MAIN_CHALLENGE_URL : CHALLENGE_URL;
  const [document] = useState(createLinuxDoVerificationDocument);
  const [renderer, setRenderer] = useState<'usable' | 'slow' | 'remount-required' | 'no-challenge' | 'denied'>(
    'usable'
  );
  const needsRemount = renderer === 'remount-required';
  // A network block can unmount the WebView and later reuse the same key.
  const mounted = mountLinuxDoWebView && !webViewBlockMessage;
  const active = visible && web && mounted && !needsRemount;
  const trackPage = useLinuxDoPageLifecycle(active && stage !== 'account', key, mainSite ? 'forum-page' : 'cdk-page');
  const blocked = visible && web && mountLinuxDoWebView && !!webViewBlockMessage;
  const mount = useMemo(() => (active ? { key } : null), [active, key]);
  const currentMount = useRef(mount);
  const loadingRef = useRef(loadingLinuxDoPage);
  useCommitRefValue(loadingRef, loadingLinuxDoPage);
  const lastProbeUrl = useRef('');
  // Results and failed documents can still be retried without a mounted WebView.
  const ownsPage = () => currentMount.current === mount && isCurrentLinuxDoPage();
  const isCurrent = () => mount !== null && ownsPage();
  const action = (run: () => void) => () => {
    if (ownsPage()) run();
  };
  const form = useLoginFormProbe({
    adapter: LOGIN_FORM_ADAPTERS.linuxdo,
    enabled: active && loginFormMode,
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

  useLayoutEffect(() => {
    currentMount.current = mount;
    // Retire blocked documents without interrupting intentional cookie handoffs.
    if (blocked) onDocumentNavigation?.(key);
    return () => {
      currentMount.current = null;
    };
  }, [blocked, key, mount, onDocumentNavigation]);

  useLayoutEffect(() => {
    lastProbeUrl.current = '';
    document.reset();
    setRenderer('usable');
    if (!visible || loginFormMode) setEntry(dedicated ? 'challenge' : 'account');
  }, [dedicated, document, key, loginFormMode, mounted, visible, web]);

  // Both CDK and the forum can wait on DoH and ECH before WebView reports progress.
  const dohVerification = encryptedDns && stage !== 'account';
  const waitForForum = dohVerification && stage === 'returning';
  const updateDeadline = useWebViewLoadDeadline({
    enabled: active,
    loading: loadingLinuxDoPage,
    timeoutMs: dohVerification ? 30_000 : undefined,
    webViewKey: key,
    onTimeout: () => {
      if (dohVerification) {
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
  const restart = (next: Entry, target?: LinuxDoVerificationEntry) => {
    currentMount.current = null;
    lastProbeUrl.current = '';
    updateDeadline(key, false);
    form.retire();
    setEntry(next);
    onResetLinuxDoWebView(target);
  };
  const showHttpFailure = (statusCode: number, url: string) => {
    if (mainChallenge && isMainChallenge(url) && statusCode === 404) return;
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
  const returnToForum = () => {
    record('return-to-forum', mainSite ? challengeUrl : challengeUrl + 'login');
    trackPage('page-return', challengeUrl);
    onForumDocument?.(key, 'challenge-return');
    updateDeadline(key, false);
    setRenderer('usable');
    setEntry('returning');
    setLoading(true);
  };
  const webViewProps = {
    injectedJavaScriptBeforeContentLoaded: waitForForum
      ? LINUXDO_DOH_FORUM_START_SCRIPT
      : dohVerification && !mainChallenge
        ? LINUXDO_DOH_CHALLENGE_START_SCRIPT
        : LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
    injectedJavaScript: stage === 'challenge' && !mainSite ? probeScript : undefined,
    source: {
      uri: loginFormMode ? LOGIN_FORM_ADAPTERS.linuxdo.loginUrl : stage === 'challenge' ? challengeUrl : FORUM_URL
    },
    onShouldStartLoadWithRequest: (request) => {
      if (!isCurrent()) return false;
      const allowed = handleLinuxDoNavigation(request);
      if (allowed && request.isTopFrame !== false) {
        trackPage('page-nav', request.url);
        form.retire();
        onDocumentNavigation?.(key, request.url);
        if (isForumDocument(request.url)) onForumDocument?.(key, 'navigation');
      }
      return allowed;
    },
    onMainFrameLoadStart: () => {
      if (!isCurrent()) return;
      document.mainFrameStarted();
      if (mainChallenge) setRenderer('usable');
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
      if (mainChallenge && isLoading) setRenderer('usable');
      const started = document.started(url, isLoading, stage === 'challenge');
      if (started.logChallengeEntry) record('challenge-open', challengeUrl);
      record('load-start', url);
      trackPage('page-start', url);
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
      trackPage(hasLoadError ? 'page-error' : 'page-end', url);
      setLoading(false);
      if (httpStatus !== undefined) showHttpFailure(httpStatus, url);
      else if (!hasLoadError) onSetLinuxDoWebViewError('', key, credentialAttempt);
      if (stage === 'challenge') {
        // WebView can report a normal main-site 404 through onHttpError before this finish.
        if (mainChallenge && !syntheticError && document.documentUrl === url && isMainChallenge(url))
          linuxDoWebViewRef.current?.injectJavaScript(probeScript);
        return;
      }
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
          : document.challengeMessage(
              event.nativeEvent.data,
              url,
              stage === 'challenge' && verificationEntry,
              linuxDoWebViewRef.current
            );
      if (result === 'returned') {
        returnToForum();
        return;
      }
      if (
        result === 'challenge' ||
        result === 'no-challenge' ||
        result === 'denied' ||
        (mainChallenge && result === 'checking')
      ) {
        setRenderer(result === 'no-challenge' || result === 'denied' ? result : 'usable');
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
      if (!document.httpFailed(url, statusCode, event.nativeEvent.hasCfMitigatedChallenge)) return;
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
    if (mainChallenge) {
      if (renderer === 'no-challenge' && isCurrent()) returnToForum();
      return;
    }
    // The user can request verification while subresources are still loading.
    // Keep load-end injection armed in case the document wasn't ready yet.
    if (waitForForum && isCurrent() && !lastProbeUrl.current && isForumDocument(document.documentUrl)) {
      linuxDoWebViewRef.current?.injectJavaScript(probeScript);
    }
    onCheckLinuxDoCookie();
  };
  return {
    active,
    action,
    check: action(check),
    stage,
    mainSite,
    mainChallenge,
    noChallenge: renderer === 'no-challenge',
    denied: renderer === 'denied',
    needsRemount,
    slow: dohVerification && renderer === 'slow',
    openWebsite: action(() => restart('challenge')),
    refresh: action(() => restart(entry === 'returning' ? 'challenge' : entry)),
    switchEntry: action(() => {
      const target = mainSite ? 'cdk' : 'main';
      if (web) restart('challenge', target);
      else {
        setEntry('challenge');
        onRetryRecovery?.(target);
      }
    }),
    retryRecovery: action(() => {
      setEntry('challenge');
      onRetryRecovery?.();
    }),
    webViewProps
  };
}
