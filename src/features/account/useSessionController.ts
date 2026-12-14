import { NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS, NODESEEK_BROWSER_FETCH_TIMEOUT_MS } from '@/sources/browserFetchTiming';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WebViewHttpError } from 'react-native-webview/lib/WebViewTypes';
import * as SecureStore from 'expo-secure-store';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { initializeRef } from '@/ui/hooks/initializeRef';
import {
  prepareRequestToSend,
  RequestCanceledError,
  withRequestBeforeSend,
  type Fetcher
} from '@/platform/network/request';
import {
  createLinuxDoWebViewFallbackFetcher,
  createNodeSeekWebViewFallbackFetcher,
  isBrowserReadPair,
  isNodeSeekRequestUrl,
  isLinuxDoRequestUrl,
  LinuxDoHiddenBrowserFailureError
} from '@/sources/browserReadGateway';

import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { browserFetchIntentFromInit, type BrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { clearManagedLoginCookies } from '@/platform/network/managedCookies';
import { recoverReadNetworkRuntime } from '@/platform/network/networkProxy';
import { legacyCookieSnapshotKeys } from '@/platform/storage/legacyCookieSnapshotMigration';
import {
  advanceCredentialWriteGeneration,
  createCredentialWriteGate,
  isCredentialWriteCurrent,
  replaceCredentialWrite
} from '@/platform/storage/credentialWriteGate';
import {
  beginDiagnosticTrace,
  diagnosticTraceForRequest,
  finishDiagnosticTrace,
  markDiagnosticStage
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { appQueryClient } from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ScopedSiteSessionEvent, SessionSite, SiteSessionEvent } from '@/domain/session/siteSessionState';
import {
  createBrowserFetchQueue,
  forumBrowserResponse,
  requestHeaderValue,
  type BrowserFetchQueueRequest,
  type BrowserFetchRequestView
} from './browserFetchQueue';
import type { BrowserMessages } from './useHiddenBrowserFetchController';
import { forumSessionEpochsAfterSourceChange, resetForumSourceQueries } from './sessionQueryOwnership';

const LINUXDO_BROWSER_FETCH_TIMEOUT_MS = 15000;

type BrowserSource = 'nodeseek' | 'linuxdo';

type PendingBrowserFetchRequest = BrowserFetchQueueRequest & {
  diagnosticTrace: DiagnosticTrace;
  diagnosticOwnsTrace: boolean;
  resolve: (response: Response) => void;
  credentialGeneration: number;
};

type MutableRef<T> = { current: T };
type WebViewStopRef = { current: { stopLoading: () => void } | null };

function diagnosticBrowserIntent(intent?: BrowserFetchIntent) {
  return {
    ...(intent?.owner ? { owner: intent.owner } : {}),
    ...(intent?.priority ? { priority: intent.priority } : {})
  };
}

function finishBrowserFetchFailure(trace: DiagnosticTrace, ownsTrace: boolean, source: SessionSite, error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const reason = message.includes('前台读取替换')
    ? 'superseded'
    : message.includes('外部地址')
      ? 'unsupported'
      : message.includes('进程已停止')
        ? 'renderer_gone'
        : normalizeDiagnosticReason(error);
  const outcome =
    reason === 'canceled'
      ? 'canceled'
      : reason === 'stale' || reason === 'superseded'
        ? 'stale'
        : reason === 'login_required' || reason === 'verification_required' || reason === 'permission_denied'
          ? 'blocked'
          : 'failure';
  markDiagnosticStage(trace, 'transport', { source, channel: 'webview', state: 'failure', reason });
  if (ownsTrace) {
    finishDiagnosticTrace(trace, outcome, { source, channel: 'webview', reason });
  }
}

function finishBrowserFetchSuccess(
  trace: DiagnosticTrace,
  ownsTrace: boolean,
  source: SessionSite,
  status: number,
  contentLength: number,
  isChallenge: boolean
) {
  markDiagnosticStage(trace, 'parse', {
    source,
    channel: 'webview',
    status,
    contentLength,
    isChallenge
  });
  if (ownsTrace) {
    finishDiagnosticTrace(trace, isChallenge ? 'blocked' : status >= 400 ? 'failure' : 'success', {
      source,
      channel: 'webview',
      status,
      ...(isChallenge ? { reason: 'verification_required' } : status >= 400 ? { reason: 'http_error' } : {})
    });
  }
}

export function useSessionController({
  refreshAnonymousUserAgent,
  commitLinuxDoWebViewUserAgent,
  commitNodeSeekWebViewUserAgent,
  defaultFetcher,
  forumSessionEpochsRef,
  linuxDoBrowserWebViewRef,
  nodeSeekBrowserWebViewRef,
  nodeSeekRecoveryThreshold,
  notify,
  onSiteSessionEvent
}: {
  refreshAnonymousUserAgent?: (source: SessionSite, isCurrent: () => boolean) => Promise<void>;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
  defaultFetcher: Fetcher;
  forumSessionEpochsRef: MutableRef<ForumSessionEpochs>;
  linuxDoBrowserWebViewRef: WebViewStopRef;
  nodeSeekBrowserWebViewRef: WebViewStopRef;
  nodeSeekRecoveryThreshold: number;
  notify: (message: string) => void;
  onSiteSessionEvent?: (event: ScopedSiteSessionEvent) => void;
}) {
  const browserFetchIds = useRef({ nodeseek: 0, linuxdo: 0 });
  const [nodeSeekBrowserFetchRequest, setNodeSeekBrowserFetchRequest] = useState<BrowserFetchRequestView | null>(null);
  const [linuxDoBrowserFetchRequest, setLinuxDoBrowserFetchRequest] = useState<BrowserFetchRequestView | null>(null);
  const [credentialGates] = useState(() => ({
    nodeseek: createCredentialWriteGate(),
    linuxdo: createCredentialWriteGate(),
    yaohuo: createCredentialWriteGate()
  }));
  const [forumSessionEpochs, setForumSessionEpochs] = useState(forumSessionEpochsRef.current);
  const browserWebViewRefs = useCommittedRef({
    linuxdo: linuxDoBrowserWebViewRef,
    nodeseek: nodeSeekBrowserWebViewRef
  });
  const createBrowserSession = useCallback(() => {
    const lifetime = new AbortController();
    const callbacks = (source: BrowserSource) => ({
      canStart: (request: PendingBrowserFetchRequest) =>
        !lifetime.signal.aborted && isCredentialWriteCurrent(credentialGates[source], request.credentialGeneration),
      onQueued: (request: PendingBrowserFetchRequest, queueLength: number) =>
        markDiagnosticStage(request.diagnosticTrace, 'guard', {
          source,
          channel: 'webview',
          state: 'queued',
          queueLength
        }),
      onStarted: (request: PendingBrowserFetchRequest, queueLength: number) =>
        markDiagnosticStage(request.diagnosticTrace, 'transport', {
          source,
          channel: 'webview',
          state: 'active',
          queueLength
        }),
      stopLoading: () => browserWebViewRefs.current[source].current?.stopLoading()
    });
    const queues = {
      nodeseek: createBrowserFetchQueue<PendingBrowserFetchRequest>({
        ...callbacks('nodeseek'),
        onActiveRequest: setNodeSeekBrowserFetchRequest,
        documentTimeoutMs: NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS,
        timeoutMs: NODESEEK_BROWSER_FETCH_TIMEOUT_MS,
        timeoutMessage: 'NodeSeek 页面读取超时'
      }),
      linuxdo: createBrowserFetchQueue<PendingBrowserFetchRequest>({
        ...callbacks('linuxdo'),
        onActiveRequest: setLinuxDoBrowserFetchRequest,
        timeoutMs: LINUXDO_BROWSER_FETCH_TIMEOUT_MS,
        timeoutMessage: 'linux.do 页面读取超时'
      })
    };
    return { lifetime, queues };
  }, [browserWebViewRefs, credentialGates]);
  const browserSessionRef = useRef<ReturnType<typeof createBrowserSession>>(null);
  initializeRef(browserSessionRef, createBrowserSession);
  useEffect(() => {
    if (browserSessionRef.current.lifetime.signal.aborted) {
      browserSessionRef.current = createBrowserSession();
      setNodeSeekBrowserFetchRequest(null);
      setLinuxDoBrowserFetchRequest(null);
    }
    const { lifetime, queues } = browserSessionRef.current;
    return () => {
      lifetime.abort();
      const failures: unknown[] = [];
      for (const queue of Object.values(queues)) {
        try {
          queue.dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, '隐藏浏览器请求清理失败');
    };
  }, [browserSessionRef, createBrowserSession]);
  const ownBrowserFetch = useCallback(
    (fetcher: Fetcher): Fetcher =>
      (input, init) => {
        const lifetime = browserSessionRef.current.lifetime.signal;
        return withRequestBeforeSend(fetcher, () => {
          if (lifetime.aborted) throw new RequestCanceledError();
        })(input, init);
      },
    [browserSessionRef]
  );

  const commitAccountStatusChange = useCallback((site: SessionSite) => {
    resetForumSourceQueries(site, appQueryClient);
    const nextScope = forumSessionEpochsAfterSourceChange(forumSessionEpochsRef.current, site);
    forumSessionEpochsRef.current = nextScope;
    setForumSessionEpochs(nextScope);
  }, []);

  const dispatchSiteSessionEvent = useCallback(
    (event: ScopedSiteSessionEvent) => {
      const trace = beginDiagnosticTrace('session', 'state-transition', {
        source: event.site,
        eventType: event.type
      });
      onSiteSessionEvent?.(event);
      markDiagnosticStage(trace, 'apply', {
        source: event.site,
        eventType: event.type,
        state: 'published'
      });
      finishDiagnosticTrace(trace, 'success', { source: event.site, state: 'published' });
    },
    [onSiteSessionEvent]
  );

  const updateNodeSeekSession = useCallback(
    (event: SiteSessionEvent) => {
      dispatchSiteSessionEvent({ ...event, site: 'nodeseek' });
    },
    [dispatchSiteSessionEvent]
  );

  const updateLinuxDoSession = useCallback(
    (event: SiteSessionEvent) => {
      dispatchSiteSessionEvent({ ...event, site: 'linuxdo' });
    },
    [dispatchSiteSessionEvent]
  );

  const enqueueBrowserFetch = useCallback(
    (source: BrowserSource, id: number, url: string, userAgent: string | undefined, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const browserFetchIntent = browserFetchIntentFromInit(init);
        const inheritedTrace = diagnosticTraceForRequest(init);
        const diagnosticTrace =
          inheritedTrace ||
          beginDiagnosticTrace('webview', 'browser-fetch', {
            source,
            channel: 'webview',
            ...diagnosticBrowserIntent(browserFetchIntent)
          });
        const request: PendingBrowserFetchRequest = {
          id,
          url,
          userAgent,
          diagnosticTrace,
          diagnosticOwnsTrace: !inheritedTrace,
          resolve,
          reject: (error) => {
            finishBrowserFetchFailure(diagnosticTrace, !inheritedTrace, source, error);
            reject(error);
          },
          credentialGeneration: credentialGates[source].generation,
          browserFetchIntent,
          beforeSend: () => prepareRequestToSend(init),
          abortSignal: init?.signal || undefined
        };
        browserSessionRef.current.queues[source].enqueue(request);
      }),
    [browserSessionRef, credentialGates]
  );

  const nodeSeekFetchWithWebView: Fetcher = useCallback(
    async (input, init) => {
      const url = String(input);
      if (!isNodeSeekRequestUrl(url)) return defaultFetcher(input, init);
      const userAgent = requestHeaderValue(init?.headers, 'User-Agent');
      return enqueueBrowserFetch('nodeseek', ++browserFetchIds.current.nodeseek, url, userAgent, init);
    },
    [defaultFetcher, enqueueBrowserFetch]
  );

  const completeNodeSeekBrowserFetch = useCallback(
    async (data: BrowserMessages['nodeseek-browser-fetch']) => {
      browserSessionRef.current.queues.nodeseek.complete(data.id, (current) => {
        if (!data.url || !isBrowserReadPair('nodeseek', data.url, current.url))
          throw new Error('NodeSeek 页面跳转到外部地址，已停止读取');
        if (!isCredentialWriteCurrent(credentialGates.nodeseek, current.credentialGeneration))
          throw new Error('请求已取消');
        if (data.error) throw new Error(data.error);
        const userAgent = sanitizeWebViewUserAgent(data.userAgent);
        if (userAgent) commitNodeSeekWebViewUserAgent(userAgent);
        const challenge = Boolean(data.challenge);
        const status = challenge ? 403 : data.httpErrorStatus || current.httpErrorStatus || 200;
        finishBrowserFetchSuccess(
          current.diagnosticTrace,
          current.diagnosticOwnsTrace,
          'nodeseek',
          status,
          (data.html || '').length,
          challenge
        );
        current.resolve(
          forumBrowserResponse(data.html || '', challenge, data.httpErrorStatus || current.httpErrorStatus, data.url)
        );
      });
    },
    [browserSessionRef, commitNodeSeekWebViewUserAgent, credentialGates]
  );

  const failNodeSeekBrowserFetchById = useCallback(
    (requestId: number, message: string, options: { skipStopLoading?: boolean } = {}) => {
      browserSessionRef.current.queues.nodeseek.cancel(requestId, message, options);
    },
    [browserSessionRef]
  );

  const markNodeSeekBrowserFetchHttpError = useCallback(
    (requestId: number, statusCode?: number) => {
      browserSessionRef.current.queues.nodeseek.markHttpError(requestId, statusCode);
    },
    [browserSessionRef]
  );

  const markNodeSeekAccountHomeLoaded = useCallback(
    (requestId: number) => {
      browserSessionRef.current.queues.nodeseek.documentLoaded(requestId);
    },
    [browserSessionRef]
  );

  const cancelLinuxDoBrowserHandoff = useCallback(() => {
    advanceCredentialWriteGeneration(credentialGates.linuxdo);
    const queue = browserSessionRef.current.queues.linuxdo;
    if (queue.active) queue.cancel(queue.active.id, '账号页面交接，请求已取消');
  }, [browserSessionRef, credentialGates]);

  const linuxDoFetchWithWebView: Fetcher = useCallback(
    async (input, init) => {
      const url = String(input);
      if (!isLinuxDoRequestUrl(url)) return defaultFetcher(input, init);
      const id = ++browserFetchIds.current.linuxdo;
      return enqueueBrowserFetch('linuxdo', id, url, requestHeaderValue(init?.headers, 'User-Agent'), init);
    },
    [defaultFetcher, enqueueBrowserFetch]
  );

  const nodeSeekFetchWithWebViewFallback = useMemo(
    () =>
      ownBrowserFetch(
        createNodeSeekWebViewFallbackFetcher({
          defaultFetcher,
          recoveryThreshold: nodeSeekRecoveryThreshold,
          recoverReadChannel: (expectedGeneration, trace) =>
            recoverReadNetworkRuntime('nodeseek', expectedGeneration, { trace }),
          webViewFetcher: ownBrowserFetch(nodeSeekFetchWithWebView)
        })
      ),
    [defaultFetcher, nodeSeekFetchWithWebView, nodeSeekRecoveryThreshold, ownBrowserFetch]
  );

  const forumFetchWithWebViewFallback = useMemo(
    () =>
      ownBrowserFetch(
        createLinuxDoWebViewFallbackFetcher({
          defaultFetcher: nodeSeekFetchWithWebViewFallback,
          recoverReadChannel: (expectedGeneration, trace) =>
            recoverReadNetworkRuntime('linuxdo', expectedGeneration, { trace }),
          webViewFetcher: ownBrowserFetch(linuxDoFetchWithWebView)
        })
      ),
    [linuxDoFetchWithWebView, nodeSeekFetchWithWebViewFallback, ownBrowserFetch]
  );

  const completeLinuxDoBrowserFetch = useCallback(
    async (data: BrowserMessages['linuxdo-browser-fetch']) => {
      browserSessionRef.current.queues.linuxdo.complete(data.id, (current) => {
        if (!data.url || !isBrowserReadPair('linuxdo', data.url, current.url))
          throw new Error('linux.do 页面跳转到外部地址，已停止读取');
        if (!isCredentialWriteCurrent(credentialGates.linuxdo, current.credentialGeneration))
          throw new Error('请求已取消');
        if (data.error)
          throw data.failureReason
            ? new LinuxDoHiddenBrowserFailureError(data.failureReason, data.error)
            : new Error(data.error);
        const userAgent = sanitizeWebViewUserAgent(data.userAgent);
        if (isLinuxDoRequestUrl(data.url) && userAgent) commitLinuxDoWebViewUserAgent(userAgent);
        const challenge = Boolean(data.challenge);
        const status = current.httpErrorStatus || (challenge ? 403 : 200);
        finishBrowserFetchSuccess(
          current.diagnosticTrace,
          current.diagnosticOwnsTrace,
          'linuxdo',
          status,
          (data.body || '').length,
          challenge
        );
        if (challenge) current.reject(new LinuxDoCloudflareError());
        else current.resolve(forumBrowserResponse(data.body || '', false, current.httpErrorStatus, data.url));
      });
    },
    [browserSessionRef, commitLinuxDoWebViewUserAgent, credentialGates]
  );

  const failLinuxDoBrowserFetchById = useCallback(
    (requestId: number, message: string, options: { skipStopLoading?: boolean } = {}) => {
      browserSessionRef.current.queues.linuxdo.cancel(requestId, message, options);
    },
    [browserSessionRef]
  );

  const markLinuxDoBrowserFetchHttpError = useCallback(
    (requestId: number, error?: WebViewHttpError) => {
      const current = browserSessionRef.current.queues.linuxdo.markHttpError(requestId, error?.statusCode);
      if (!current || !error) return;
      markDiagnosticStage(current.diagnosticTrace, 'transport', {
        source: 'linuxdo',
        channel: 'webview',
        status: error.statusCode,
        hasCfMitigatedChallenge: error.hasCfMitigatedChallenge
      });
      if (error.hasCfMitigatedChallenge && isBrowserReadPair('linuxdo', error.url, current.url)) {
        void completeLinuxDoBrowserFetch({ id: requestId, url: error.url, challenge: true });
      } else if (
        error.statusCode === 404 &&
        error.hasEmptyResponseBody === true &&
        error.url === 'https://linux.do/session/current.json' &&
        current.url === error.url
      ) {
        void completeLinuxDoBrowserFetch({ id: requestId, url: error.url, body: '' });
      }
    },
    [browserSessionRef, completeLinuxDoBrowserFetch]
  );

  const clearManagedLoginState = useCallback(
    async (source: SessionSite, isAccountCurrent: () => boolean = () => true) => {
      const trace = beginDiagnosticTrace('credential', 'clear', { source });
      const gate = credentialGates[source];
      const sessionEpoch = forumSessionEpochsRef.current[source];
      const generation = gate.generation + 1;
      const isCurrent = () =>
        isCredentialWriteCurrent(gate, generation) &&
        forumSessionEpochsRef.current[source] === sessionEpoch &&
        isAccountCurrent();
      try {
        if (!isAccountCurrent()) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
          return false;
        }
        const cleared = await replaceCredentialWrite(gate, async () => {
          if (!isCurrent()) return false;
          await clearManagedLoginCookies(source, undefined, trace);
          return isCurrent();
        });
        if (!cleared || !isCurrent()) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
          return false;
        }
        const legacyKeys = legacyCookieSnapshotKeys(source);
        const [cleanup] = await Promise.all([
          Promise.allSettled(legacyKeys.map((key) => SecureStore.deleteItemAsync(key))),
          refreshAnonymousUserAgent?.(source, isCurrent)
        ]);
        if (!isCurrent()) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
          return false;
        }
        const legacyCleanupFailed = cleanup.some((result) => result.status === 'rejected');
        dispatchSiteSessionEvent({ type: 'cleared', site: source });
        finishDiagnosticTrace(trace, legacyCleanupFailed ? 'partial' : 'success', {
          source,
          ...(legacyCleanupFailed ? { reason: 'storage_error' } : {})
        });
        if (legacyCleanupFailed) {
          notify('登录 Cookie 已清除，但旧版本机快照清理未完成。');
        }
        return true;
      } catch (error) {
        if (!isCurrent()) {
          finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
          return false;
        }
        const message = `${source === 'nodeseek' ? 'NodeSeek' : source === 'linuxdo' ? 'linux.do' : '妖火'} 登录清理未完成，请重试。`;
        dispatchSiteSessionEvent({ type: 'check-failed', message, site: source });
        finishDiagnosticTrace(trace, 'failure', {
          source,
          reason: normalizeDiagnosticReason(error)
        });
        throw error;
      }
    },
    [credentialGates, dispatchSiteSessionEvent, forumSessionEpochsRef, notify, refreshAnonymousUserAgent]
  );

  return {
    cancelLinuxDoBrowserHandoff,
    clearManagedLoginState,
    commitAccountStatusChange,
    completeLinuxDoBrowserFetch,
    completeNodeSeekBrowserFetch,
    failLinuxDoBrowserFetchById,
    failNodeSeekBrowserFetchById,
    forumFetchWithWebViewFallback,
    nodeSeekFetchWithWebViewFallback,
    forumSessionEpochs,
    hiddenBrowserFetchRequests: {
      linuxDo: linuxDoBrowserFetchRequest,
      nodeSeek: nodeSeekBrowserFetchRequest
    },
    markLinuxDoBrowserFetchHttpError,
    markNodeSeekBrowserFetchHttpError,
    markNodeSeekAccountHomeLoaded,
    updateLinuxDoSession,
    updateNodeSeekSession
  };
}
