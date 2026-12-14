import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { AppState } from 'react-native';
import type { WebView, WebViewMessageEvent, WebViewProps } from 'react-native-webview';
import { LINUXDO_URL } from '@/domain/forum/sourceUrls';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { shouldOpenLinuxDoLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import { LINUXDO_WEBVIEW_PROBE_SCRIPT } from '@/platform/network/loginWebViewScripts';
import { useCommitRefValue, useCommittedRef } from '@/ui/hooks/useCommittedRef';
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
  credentialAttempt: number;
  githubAuthMode?: boolean;
  loginFormMode: boolean;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  loadingLinuxDoPage: boolean;
  showLinuxDoPanel: boolean;
  handleLinuxDoNavigation: (request: LoginNavigationRequest) => boolean;
  handleLinuxDoOAuthNavigation?: (request: LoginNavigationRequest) => boolean;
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
  dedicated,
  mounted,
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
}: LinuxDoVerificationPageProps & { dedicated: boolean; web: boolean; mounted: boolean }) {
  const [document] = useState(() => createLinuxDoVerificationDocument(dedicated && !loginFormMode && !githubAuthMode));
  const [pageSnapshot, setPageSnapshot] = useState(document.snapshot);
  const { stage, needsRemount } = pageSnapshot;
  const [observedAppActive, setObservedAppActive] = useState(() => AppState.currentState === 'active');
  const effectiveAppActive = appActive ?? observedAppActive;
  const publishPage = useCallback(() => setPageSnapshot(document.snapshot), [document]);
  const current = useCommittedRef({ key, visible, web });
  const loadingRef = useRef(loadingLinuxDoPage);
  useCommitRefValue(loadingRef, loadingLinuxDoPage);
  const lastProbeInjectedRef = useRef<{ key: number; url: string } | null>(null);
  const isCurrent = () =>
    current.current.key === key && current.current.visible && current.current.web && !document.snapshot.needsRemount;
  const form = useLoginFormProbe({
    adapter: LOGIN_FORM_ADAPTERS.linuxdo,
    enabled: visible && mounted && web && !needsRemount && loginFormMode && !githubAuthMode,
    webViewKey: key,
    webViewRef: linuxDoWebViewRef,
    onRetired: onLoginFormDocumentRetired
  });
  const record = useCallback(
    (
      action: LinuxDoVerificationPageEvent['verificationAction'],
      url: string,
      fields: Partial<LinuxDoVerificationPageEvent> = {}
    ) =>
      onVerificationPageEvent?.(
        { ...fields, verificationAction: action, verificationPage: verificationPage(url) },
        key
      ),
    [key, onVerificationPageEvent]
  );

  useEffect(() => {
    if (!githubAuthMode || !visible || appActive !== undefined) return;
    setObservedAppActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', (nextState) => {
      setObservedAppActive(nextState === 'active');
    });
    return () => subscription.remove();
  }, [appActive, githubAuthMode, visible]);

  useEffect(() => {
    document.observeVisibility(visible, dedicated, loginFormMode || githubAuthMode);
    publishPage();
  }, [dedicated, document, githubAuthMode, loginFormMode, publishPage, visible]);

  useEffect(() => {
    lastProbeInjectedRef.current = null;
    document.resetDocument();
    publishPage();
  }, [document, key, publishPage, visible]);

  const updateDeadline = useWebViewLoadDeadline({
    enabled: visible && web && mounted && !needsRemount && (!githubAuthMode || effectiveAppActive),
    loading: loadingLinuxDoPage,
    webViewKey: key,
    onTimeout: () => {
      record('load-timeout', document.documentUrl, { reason: 'timeout', hasLoadError: true });
      document.requireRemount();
      publishPage();
      loadingRef.current = false;
      onSetLoadingLinuxDoPage(false, key);
      onSetLinuxDoWebViewError('页面打开超时，请检查网络后重新打开。', key, credentialAttempt);
    }
  });
  const setLoading = (value: boolean) => {
    loadingRef.current = value;
    updateDeadline(key, value);
    onSetLoadingLinuxDoPage(value, key);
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

  const openChallenge = () => {
    lastProbeInjectedRef.current = null;
    updateDeadline(key, false);
    form.retire();
    record('alternate-manual', CHALLENGE_URL);
    document.showChallenge();
    publishPage();
    if (web) onResetLinuxDoWebView();
    else onRetryRecovery?.();
  };
  const refresh = () => {
    lastProbeInjectedRef.current = null;
    updateDeadline(key, false);
    form.retire();
    if (stage !== 'account') {
      document.showChallenge();
      publishPage();
    }
    onResetLinuxDoWebView();
  };
  const webViewProps: WebViewProps = {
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
      lastProbeInjectedRef.current = null;
      form.retire();
    },
    onLoadProgress: (event) => {
      if (isCurrent() && loadingRef.current && event.nativeEvent.progress >= 0.8) setLoading(false);
    },
    onLoadStart: (event) => {
      if (!isCurrent()) return;
      const url = event?.nativeEvent.url || '';
      const isLoading = event?.nativeEvent.loading !== false;
      if (isLoading || (url && url.split('#', 1)[0] !== lastProbeInjectedRef.current?.url)) {
        lastProbeInjectedRef.current = null;
      }
      if (isForumDocument(url)) onForumDocument?.(key, 'navigation');
      const started = document.started(url, isLoading, stage);
      if (started.logChallengeEntry) record('challenge-open', CHALLENGE_URL);
      record('load-start', url);
      publishPage();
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
        const previous = lastProbeInjectedRef.current;
        if (!previous || previous.key !== key || previous.url !== normalizedUrl) {
          lastProbeInjectedRef.current = { key, url: normalizedUrl };
          linuxDoWebViewRef.current?.injectJavaScript(LINUXDO_WEBVIEW_PROBE_SCRIPT);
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
          : document.challengeMessage(event.nativeEvent.data, url, stage);
      if (result === 'returned') {
        record('return-to-forum', CHALLENGE_URL + 'login');
        onForumDocument?.(key, 'challenge-return');
        publishPage();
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
      document.failed(url);
      const description = event.nativeEvent.description ?? '';
      const reason = /ERR_(?:NAME_NOT_RESOLVED|DNS_)/.test(description)
        ? 'dns_error'
        : /ERR_(?:SSL_|CERT_)/.test(description)
          ? 'tls_error'
          : 'network_error';
      record('load-error', url, { reason, hasLoadError: true });
      document.requireRemount();
      publishPage();
      setLoading(false);
      const closed = /\bERR_CONNECTION_(?:CLOSED|RESET)\b/.test(description);
      onSetLinuxDoWebViewError(
        closed
          ? '网页连接已关闭。请重新打开，如果仍然失败，请切换网络后再试。'
          : '页面加载失败，请检查网络后重新打开。',
        key,
        credentialAttempt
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
      record('renderer-gone', document.documentUrl, { reason: 'renderer_gone', hasLoadError: true });
      document.requireRemount();
      publishPage();
      setLoading(false);
      onSetLinuxDoWebViewError('验证页面已停止，请重新打开。', key, credentialAttempt);
    }
  };
  return { stage, needsRemount, openChallenge, refresh, webViewProps };
}
