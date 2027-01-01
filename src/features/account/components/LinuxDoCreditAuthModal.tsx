import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react-native';
import { View } from 'react-native';
import { AppWebView } from '@/ui/AppWebView';
import { LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { LINUXDO_CREDIT_URL } from '@/domain/forum/linuxDoCredit';
import { linuxDoCreditAuthScript } from '../linuxDoCreditAuthScript';
import { shouldOpenLoginWebViewUrl } from '../loginWebViewNavigation';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { hiddenBrowserStyles, type AccountHostStyles } from '../accountHostStyles';
import type { useLinuxDoCreditAuthController } from '../useLinuxDoCreditAuthController';
import { connectFailure, isConnectApproval } from './connectNavigation';
import { useWebViewLoadDeadline } from './useWebViewLoadDeadline';
import { useLinuxDoPageLifecycle } from './useLinuxDoPageLifecycle';

const CREDIT_HOME_URL = `${LINUXDO_CREDIT_URL}/home`;
const CREDIT_NAVIGATION_ORIGINS = [
  LINUXDO_CREDIT_URL,
  'https://connect.linux.do',
  'https://linux.do',
  'https://challenges.cloudflare.com'
];

function creditDocumentUrl(rawUrl?: string) {
  if (!rawUrl) return '';
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return rawUrl.split('#', 1)[0];
  }
}

function creditNavigationAllowed({ url }: LoginNavigationRequest) {
  return shouldOpenLoginWebViewUrl(url, CREDIT_NAVIGATION_ORIGINS);
}

type CreditDocumentRecord = {
  url: string;
  phase: 'loading' | 'settled' | 'failed';
  progress: 'awaiting-start' | 'started' | 'finished-before-start' | 'finished';
  error?: string | number;
};

type DeferredHttpError = {
  url: string;
  statusCode: number;
};

type CreditWebViewDocumentState = {
  kind: 'document';
  key: number;
  sourceUri: string;
  current: CreditDocumentRecord | null;
  pending: string | null;
  retiredUnsettledUrls: Set<string>;
  rejectedNavigationUrls: Set<string>;
  deferredHttpError: DeferredHttpError | null;
};

type CreditWebViewPage = CreditWebViewDocumentState | { kind: 'reopen'; key: number; error: string };

function createCreditWebViewDocumentState(key: number, sourceUri = CREDIT_HOME_URL): CreditWebViewDocumentState {
  return {
    kind: 'document',
    key,
    sourceUri,
    current: null,
    pending: creditDocumentUrl(sourceUri),
    retiredUnsettledUrls: new Set(),
    rejectedNavigationUrls: new Set(),
    deferredHttpError: null
  };
}

function hasMainFrameStarted(document: CreditDocumentRecord) {
  return document.progress === 'started' || document.progress === 'finished';
}

function hasLoadEnded(document: CreditDocumentRecord) {
  return document.progress === 'finished-before-start' || document.progress === 'finished';
}

function retireDocument(doc: CreditWebViewDocumentState) {
  if (doc.current && !hasLoadEnded(doc.current)) doc.retiredUnsettledUrls.add(doc.current.url);
}

function retirePending(doc: CreditWebViewDocumentState) {
  if (doc.pending) doc.retiredUnsettledUrls.add(doc.pending);
}

function isApprovalPending({ pending, current }: CreditWebViewDocumentState) {
  return isConnectApproval(pending) || (current?.phase === 'loading' && isConnectApproval(current.url));
}

function projectCreditPage(page: CreditWebViewPage) {
  const { kind, key } = page;
  if (kind === 'reopen') return { kind, key, loading: false, error: page.error };
  const failure = page.current?.error;
  const recovery = typeof failure === 'number' && page.current ? connectFailure(page.current.url, failure) : undefined;
  const approving = isApprovalPending(page);
  return {
    kind,
    key,
    recovery,
    approving,
    sourceUri: page.sourceUri,
    loading: approving || !page.current || page.current.phase === 'loading',
    error: recovery?.message ?? (typeof failure === 'number' ? `LDC 页面加载失败：HTTP ${failure}` : (failure ?? ''))
  };
}

function failDocument(document: CreditDocumentRecord, description: string | number) {
  document.phase = 'failed';
  document.error =
    typeof description === 'number' ? description : `LDC 页面加载失败：${description || '请检查网络后重试。'}`;
}

function replaceDocument(
  doc: CreditWebViewDocumentState,
  url: string,
  phase: CreditDocumentRecord['phase'],
  progress: CreditDocumentRecord['progress'],
  failure?: string | number
) {
  const record: CreditDocumentRecord = { url, phase, progress };
  if (failure !== undefined) failDocument(record, failure);
  doc.current = record;
  doc.pending = null;
}

type CreditAuthModalProps = {
  panel: ReturnType<typeof useLinuxDoCreditAuthController>['panel'];
  styles: AccountHostStyles;
  webViewBlockMessage: string;
};

export function LinuxDoCreditAuthModal({ panel, styles, webViewBlockMessage }: CreditAuthModalProps) {
  const { document, failSilent } = panel;
  useEffect(() => {
    if (document?.mode === 'silent' && webViewBlockMessage) failSilent();
  }, [document, failSilent, webViewBlockMessage]);
  if (document?.mode === 'silent') {
    return webViewBlockMessage ? null : (
      <View
        pointerEvents="none"
        style={hiddenBrowserStyles.host}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <AppWebView
          intent={{ purpose: 'navigation', origins: CREDIT_NAVIGATION_ORIGINS }}
          testID="linuxdo-credit-silent-webview"
          style={hiddenBrowserStyles.webView}
          containerStyle={hiddenBrowserStyles.webView}
          ref={panel.webViewRef}
          source={{ uri: CREDIT_HOME_URL }}
          userAgent={document.userAgent}
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          setSupportMultipleWindows={false}
          injectedJavaScript={linuxDoCreditAuthScript(document.nonce)}
          onShouldStartLoadWithRequest={creditNavigationAllowed}
          onMainFrameLoadStart={({ nativeEvent }) => {
            if (creditNavigationAllowed(nativeEvent)) return;
            failSilent();
          }}
          onMessage={panel.handleMessage}
          onError={failSilent}
          onHttpError={(event) => {
            if (event.nativeEvent.statusCode >= 400 && event.nativeEvent.statusCode !== 403) failSilent();
          }}
          onRenderProcessGone={failSilent}
          renderError={() => <View style={styles.webView} />}
        />
      </View>
    );
  }
  return (
    <ManualCreditAuthModal
      key={`${panel.generation}:${Boolean(webViewBlockMessage)}`}
      panel={panel}
      styles={styles}
      webViewBlockMessage={webViewBlockMessage}
    />
  );
}

function ManualCreditAuthModal({ panel, styles, webViewBlockMessage }: CreditAuthModalProps) {
  const activePage = useRef<CreditWebViewPage>(null);
  initializeRef(activePage, () => createCreditWebViewDocumentState(0));
  const [snapshot, setSnapshot] = useState(() => projectCreditPage(activePage.current));
  const mounted = panel.visible && Boolean(panel.document) && !webViewBlockMessage;
  const trackPage = useLinuxDoPageLifecycle(mounted && snapshot.kind === 'document', snapshot.key, 'credit-page');
  const active = useCommittedRef(mounted);
  useLayoutEffect(
    () => () => {
      active.current = false;
    },
    [active]
  );
  const currentPage = () => {
    const page = activePage.current;
    return active.current && page?.key === snapshot.key ? page : null;
  };
  const currentDocument = () => {
    const page = currentPage();
    return page?.kind === 'document' ? page : null;
  };
  const reopenPage = (key: number, error: string) => {
    const next = { kind: 'reopen' as const, key: key + 1, error };
    activePage.current = next;
    setSnapshot(projectCreditPage(next));
  };
  const updateDeadline = useWebViewLoadDeadline({
    enabled: mounted && snapshot.kind === 'document',
    loading: snapshot.loading,
    webViewKey: snapshot.key,
    onTimeout: (key) => {
      if (activePage.current?.key === key) reopenPage(key, 'LDC 页面打开超时：请检查网络后重新打开。');
    }
  });
  const publishPage = (page: CreditWebViewPage) => {
    const next = projectCreditPage(page);
    updateDeadline(next.key, next.loading);
    setSnapshot(next);
  };
  const refresh = () => {
    const page = currentPage();
    if (!page || (page.kind === 'document' && isApprovalPending(page))) return;
    const candidate = page.kind === 'document' ? page.current?.url || page.pending || page.sourceUri : CREDIT_HOME_URL;
    const restart = (snapshot.kind === 'document' && snapshot.recovery?.restart) || isConnectApproval(candidate);
    const reloadUrl = !restart && creditNavigationAllowed({ url: candidate }) ? candidate : CREDIT_HOME_URL;
    if (restart || page.kind === 'reopen' || !page.current || !hasLoadEnded(page.current)) {
      // Android gives us the URL on finish, so an in-flight reload needs a new WebView owner.
      updateDeadline(page.key, false);
      const next = createCreditWebViewDocumentState(page.key + 1, reloadUrl);
      activePage.current = next;
      publishPage(next);
      return;
    }
    retirePending(page);
    page.current = null;
    page.pending = reloadUrl;
    page.deferredHttpError = null;
    publishPage(page);
    panel.webViewRef.current?.reload();
  };

  const recovery = mounted && snapshot.kind === 'document' ? snapshot.recovery : undefined;
  const approving = mounted && snapshot.kind === 'document' && snapshot.approving;
  return (
    <LoginWebViewModal
      visible={panel.visible}
      title="连接 LDC"
      subtitle={recovery ? undefined : '请在官网完成登录或授权，完成后返回刷新'}
      loading={mounted ? snapshot.loading : !webViewBlockMessage && panel.preparing}
      loadingText={approving ? '正在等待授权结果…' : '正在打开 LDC…'}
      error={webViewBlockMessage || panel.error || snapshot.error}
      onClose={() => panel.close()}
      primaryAction={
        recovery ? (
          <LoginWebViewAction
            icon={RefreshCw}
            primary
            label={recovery.restart ? '重新连接 LDC' : '重试当前页'}
            onPress={refresh}
          />
        ) : (
          <LoginWebViewAction
            icon={Check}
            primary
            disabled={!mounted || snapshot.kind !== 'document' || approving}
            label="完成并刷新"
            onPress={() => {
              const doc = currentDocument();
              if (doc && !isApprovalPending(doc) && !projectCreditPage(doc).recovery) return panel.complete();
            }}
          />
        )
      }
      refreshAction={
        !recovery && (
          <LoginWebViewAction
            icon={RefreshCw}
            label="刷新页面"
            displayLabel=""
            disabled={approving || Boolean(webViewBlockMessage) || panel.preparing}
            onPress={panel.document ? refresh : panel.retry}
          />
        )
      }
    >
      {mounted && panel.document && snapshot.kind === 'document' ? (
        <AppWebView
          intent={{ purpose: 'navigation', origins: CREDIT_NAVIGATION_ORIGINS }}
          key={snapshot.key}
          testID="linuxdo-credit-webview"
          pointerEvents={approving ? 'none' : 'auto'}
          style={styles.webView}
          ref={panel.webViewRef}
          source={{ uri: snapshot.sourceUri }}
          userAgent={panel.document.userAgent}
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={(request) => {
            const doc = currentDocument();
            if (!doc) return false;
            if (!creditNavigationAllowed(request)) {
              doc.rejectedNavigationUrls.add(request.url);
              return false;
            }
            if (request.isTopFrame === true) {
              const nextUrl = creditDocumentUrl(request.url);
              const approval = isConnectApproval(nextUrl);
              if (approval && isApprovalPending(doc)) return false;
              trackPage('page-nav', request.url);
              if (doc.pending !== nextUrl) retirePending(doc);
              doc.pending = nextUrl;
              doc.deferredHttpError = null;
              if (approval) publishPage(doc);
            }
            return true;
          }}
          onMainFrameLoadStart={(event) => {
            const doc = currentDocument();
            if (!doc) return;
            if (!creditNavigationAllowed(event.nativeEvent)) {
              panel.webViewRef.current?.stopLoading();
              retireDocument(doc);
              retirePending(doc);
              replaceDocument(
                doc,
                doc.current?.url || doc.sourceUri,
                'failed',
                'started',
                '无法在应用内确认此验证页面，请重试或打开官网。'
              );
              publishPage(doc);
              return;
            }
            trackPage('page-start', event.nativeEvent.url);
            const nextUrl = creditDocumentUrl(event.nativeEvent.url);
            // Real Android Chromium fires onReceivedHttpError (and error-page onReceivedError) before commit-time onPageStarted.
            // Consume that late commit-time start for the same pre-start failed document without clearing its error banner.
            if (
              doc.current &&
              doc.current.phase === 'failed' &&
              !hasMainFrameStarted(doc.current) &&
              !doc.pending &&
              (!nextUrl || doc.current.url === nextUrl)
            ) {
              doc.current.progress = hasLoadEnded(doc.current) ? 'finished' : 'started';
              doc.deferredHttpError = null;
              return;
            }
            const matchedDeferredHttpError =
              nextUrl && doc.deferredHttpError && doc.deferredHttpError.url === nextUrl ? doc.deferredHttpError : null;
            doc.deferredHttpError = null;
            retireDocument(doc);
            if (doc.pending !== nextUrl) retirePending(doc);
            replaceDocument(
              doc,
              nextUrl || doc.pending || doc.current?.url || doc.sourceUri,
              'loading',
              'started',
              matchedDeferredHttpError?.statusCode
            );
            publishPage(doc);
          }}
          // Android onLoadStart is backed by doUpdateVisitedHistory and must not advance main-frame state or clear errors.
          onLoadStart={() => undefined}
          onLoadEnd={(event) => {
            const doc = currentDocument();
            if (!doc) return;
            const eventUrl = creditDocumentUrl(event.nativeEvent.url);
            const failed = 'code' in event.nativeEvent;
            const matchesCurrent = Boolean(doc.current && (!eventUrl || eventUrl === doc.current.url));
            const matchesPending = Boolean(doc.pending && (!eventUrl || eventUrl === doc.pending));
            const deferred = doc.deferredHttpError;
            if (matchesCurrent || matchesPending) trackPage(failed ? 'page-error' : 'page-end', eventUrl);
            if (!failed && deferred && eventUrl === deferred.url && (!doc.pending || matchesPending)) {
              if (!matchesCurrent) retireDocument(doc);
              replaceDocument(
                doc,
                eventUrl,
                'failed',
                matchesCurrent && doc.current && hasMainFrameStarted(doc.current)
                  ? 'finished'
                  : 'finished-before-start',
                deferred.statusCode
              );
              doc.deferredHttpError = null;
              publishPage(doc);
              return;
            }
            if (matchesCurrent && doc.current) {
              doc.current.progress = hasMainFrameStarted(doc.current) ? 'finished' : 'finished-before-start';
              if (failed) doc.current.phase = 'failed';
              else if (doc.current.phase !== 'failed') doc.current.phase = 'settled';
              publishPage(doc);
              return;
            }
            if (matchesPending && doc.pending) {
              if (failed || !doc.current) {
                retireDocument(doc);
                replaceDocument(doc, eventUrl || doc.pending, failed ? 'failed' : 'settled', 'finished-before-start');
                doc.deferredHttpError = null;
                publishPage(doc);
              }
              return;
            }
            if (
              !failed &&
              !doc.pending &&
              doc.current?.phase === 'loading' &&
              !doc.retiredUnsettledUrls.has(eventUrl) &&
              creditNavigationAllowed(event.nativeEvent)
            ) {
              retireDocument(doc);
              replaceDocument(doc, eventUrl, 'settled', 'finished-before-start');
              publishPage(doc);
            }
          }}
          onError={(event) => {
            const doc = currentDocument();
            if (!doc) {
              event.preventDefault?.();
              return;
            }
            const eventUrl = creditDocumentUrl(event.nativeEvent.url);
            const matchesPending = Boolean(doc.pending && eventUrl === doc.pending);
            const matchesCurrent = Boolean(doc.current && (!eventUrl || eventUrl === doc.current.url));
            // A main-frame POST may reuse a historical URL without a shouldStart callback.
            const retiredCancellation =
              doc.retiredUnsettledUrls.has(eventUrl) && event.nativeEvent.description === 'net::ERR_ABORTED';
            if (
              eventUrl &&
              !matchesPending &&
              !matchesCurrent &&
              (retiredCancellation || doc.rejectedNavigationUrls.has(event.nativeEvent.url))
            ) {
              event.preventDefault?.();
              return;
            }
            doc.deferredHttpError = null;
            if (matchesPending && doc.pending) {
              retireDocument(doc);
              replaceDocument(doc, eventUrl, 'failed', 'awaiting-start', event.nativeEvent.description);
            } else if (matchesCurrent && doc.current) {
              if (!eventUrl) doc.pending = null;
              if (hasLoadEnded(doc.current)) doc.current.progress = 'finished-before-start';
              failDocument(doc.current, event.nativeEvent.description);
            } else {
              retireDocument(doc);
              if (doc.pending !== eventUrl) retirePending(doc);
              replaceDocument(
                doc,
                eventUrl || doc.pending || doc.sourceUri,
                'failed',
                'awaiting-start',
                event.nativeEvent.description
              );
            }
            publishPage(doc);
          }}
          onHttpError={(event) => {
            const doc = currentDocument();
            const { statusCode, url } = event.nativeEvent;
            if (!doc || statusCode < 400 || !creditNavigationAllowed(event.nativeEvent)) return;
            const eventUrl = creditDocumentUrl(url);
            const matchesPending = Boolean(doc.pending && eventUrl === doc.pending);
            const matchesCurrent = Boolean(doc.current && eventUrl === doc.current.url);
            // Android onHttpError lacks headers/body, so let the visible LDC homepage render its own 403 challenge or refusal.
            if (eventUrl === CREDIT_HOME_URL && statusCode === 403) {
              if (matchesPending && doc.pending) {
                if (doc.current && doc.current.url !== eventUrl) retireDocument(doc);
                replaceDocument(doc, eventUrl, 'loading', 'awaiting-start');
              }
              doc.deferredHttpError = null;
              publishPage(doc);
              return;
            }
            if (matchesPending && doc.pending) {
              retireDocument(doc);
              replaceDocument(doc, eventUrl, 'failed', 'awaiting-start', statusCode);
              doc.deferredHttpError = null;
              publishPage(doc);
              return;
            }
            if (matchesCurrent && doc.current && !hasLoadEnded(doc.current) && !doc.pending) {
              doc.deferredHttpError = null;
              failDocument(doc.current, statusCode);
              publishPage(doc);
              return;
            }
            doc.deferredHttpError = { url: eventUrl, statusCode };
          }}
          onRenderProcessGone={() => {
            const doc = currentDocument();
            if (!doc) return;
            updateDeadline(doc.key, false);
            reopenPage(doc.key, 'LDC 登录页面已停止，请刷新页面重试。');
          }}
          renderError={() => <View style={styles.webView} />}
        />
      ) : null}
    </LoginWebViewModal>
  );
}
