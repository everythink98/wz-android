import { NODESEEK_ACCOUNT_DOCUMENT_TIMEOUT_MS, NODESEEK_BROWSER_FETCH_TIMEOUT_MS } from '@/sources/browserFetchTiming';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WebViewHttpError } from 'react-native-webview/lib/WebViewTypes';
import * as SecureStore from 'expo-secure-store';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { withForumSourceReadEligibility } from '@/sources/forumSourceReadAttempt';
import { initializeRef } from '@/ui/hooks/initializeRef';
import {
  prepareDeferredRequestToSend,
  requestBodyCleanup,
  withAbortableTimeout,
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
import type { NetworkReads } from '@/platform/network/useNetworkProxyRuntime';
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
import type { QueryClient } from '@tanstack/react-query';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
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
type BrowserCompletion =
  | [source: 'nodeseek', data: BrowserMessages['nodeseek-browser-fetch']]
  | [source: 'linuxdo', data: BrowserMessages['linuxdo-browser-fetch']];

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
  const reason = message.includes('外部地址')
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
  request: Readonly<PendingBrowserFetchRequest>,
  source: BrowserSource,
  status: number,
  contentLength: number,
  isChallenge: boolean
) {
  const fields = { source, channel: 'webview' as const, status };
  markDiagnosticStage(request.diagnosticTrace, 'parse', { ...fields, contentLength, isChallenge });
  if (request.diagnosticOwnsTrace) {
    finishDiagnosticTrace(request.diagnosticTrace, isChallenge ? 'blocked' : status >= 400 ? 'failure' : 'success', {
      ...fields,
      ...(isChallenge ? { reason: 'verification_required' } : status >= 400 ? { reason: 'http_error' } : {})
    });
  }
}

export function useSessionController({
  client,
  refreshAnonymousUserAgent,
  commitLinuxDoWebViewUserAgent,
  commitNodeSeekWebViewUserAgent,
  defaultFetcher,
  networkReads,
  forumSessionEpochsRef,
  linuxDoBrowserWebViewRef,
  nodeSeekBrowserWebViewRef,
  nodeSeekRecoveryThreshold,
  notify,
  onSiteSessionEvent
}: {
  client: QueryClient;
  refreshAnonymousUserAgent: (source: SessionSite, isCurrent: () => boolean) => Promise<void>;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
  defaultFetcher: Fetcher;
  networkReads?: NetworkReads;
  forumSessionEpochsRef: MutableRef<ForumSessionEpochs>;
  linuxDoBrowserWebViewRef: WebViewStopRef;
  nodeSeekBrowserWebViewRef: WebViewStopRef;
  nodeSeekRecoveryThreshold: number;
  notify: (message: string) => void;
  onSiteSessionEvent: (event: ScopedSiteSessionEvent) => boolean;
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

  const commitAccountStatusChange = useCallback(
    (site: SessionSite) => {
      resetForumSourceQueries(site, client);
      const nextScope = forumSessionEpochsAfterSourceChange(forumSessionEpochsRef.current, site);
      forumSessionEpochsRef.current = nextScope;
      setForumSessionEpochs(nextScope);
    },
    [client, forumSessionEpochsRef]
  );

  const dispatchSiteSessionEvent = useCallback(
    (event: ScopedSiteSessionEvent) => {
      const trace = beginDiagnosticTrace('session', 'state-transition', {
        source: event.site,
        eventType: event.type
      });
      const applied = onSiteSessionEvent(event);
      finishDiagnosticTrace(trace, applied ? 'success' : 'stale', {
        source: event.site,
        eventType: event.type,
        ...(applied ? { state: 'applied' as const } : { reason: 'stale' as const })
      });
      return applied;
    },
    [onSiteSessionEvent]
  );

  const updateNodeSeekSession = useCallback(
    (event: SiteSessionEvent) => {
      return dispatchSiteSessionEvent({ ...event, site: 'nodeseek' });
    },
    [dispatchSiteSessionEvent]
  );

  const updateLinuxDoSession = useCallback(
    (event: SiteSessionEvent) => {
      return dispatchSiteSessionEvent({ ...event, site: 'linuxdo' });
    },
    [dispatchSiteSessionEvent]
  );

  const { completeLinuxDoBrowserFetch, completeNodeSeekBrowserFetch } = useMemo(() => {
    const complete = async (...[source, data]: BrowserCompletion) => {
      browserSessionRef.current.queues[source].complete(data.id, (current) => {
        if (!data.url || !isBrowserReadPair(source, data.url, current.url))
          throw new Error(`${sourceCatalog[source].label} 页面跳转到外部地址，已停止读取`);
        if (!isCredentialWriteCurrent(credentialGates[source], current.credentialGeneration))
          throw new RequestCanceledError();
        if (data.error) {
          if (source === 'linuxdo' && data.failureReason)
            throw new LinuxDoHiddenBrowserFailureError(data.failureReason, data.error);
          throw new Error(data.error);
        }
        const userAgent = sanitizeWebViewUserAgent(data.userAgent);
        if (userAgent) {
          if (source === 'linuxdo') commitLinuxDoWebViewUserAgent(userAgent);
          else commitNodeSeekWebViewUserAgent(userAgent);
        }
        const body = (source === 'linuxdo' ? data.body : data.html) || '';
        const challenge = Boolean(data.challenge);
        if (source === 'linuxdo' && challenge) {
          finishBrowserFetchSuccess(current, source, current.httpErrorStatus || 403, body.length, true);
          current.reject(new LinuxDoCloudflareError());
          return;
        }
        const status = (source === 'nodeseek' && data.httpErrorStatus) || current.httpErrorStatus;
        const response = forumBrowserResponse(body, challenge, status, data.url);
        finishBrowserFetchSuccess(current, source, response.status, body.length, challenge);
        current.resolve(response);
      });
    };
    return {
      completeNodeSeekBrowserFetch: (data: BrowserMessages['nodeseek-browser-fetch']) => complete('nodeseek', data),
      completeLinuxDoBrowserFetch: (data: BrowserMessages['linuxdo-browser-fetch']) => complete('linuxdo', data)
    };
  }, [browserSessionRef, commitLinuxDoWebViewUserAgent, commitNodeSeekWebViewUserAgent, credentialGates]);

  const browserQueueControls = useMemo(() => {
    const cancel =
      (source: BrowserSource) => (requestId: number, message: string, options?: { skipStopLoading?: boolean }) => {
        browserSessionRef.current.queues[source].cancel(requestId, message, options);
      };
    return {
      failNodeSeekBrowserFetchById: cancel('nodeseek'),
      failLinuxDoBrowserFetchById: cancel('linuxdo'),
      markNodeSeekBrowserFetchHttpError(requestId: number, statusCode?: number) {
        browserSessionRef.current.queues.nodeseek.markHttpError(requestId, statusCode);
      },
      markNodeSeekAccountHomeLoaded(requestId: number) {
        browserSessionRef.current.queues.nodeseek.documentLoaded(requestId);
      }
    };
  }, [browserSessionRef]);

  const cancelLinuxDoBrowserHandoff = useCallback(() => {
    advanceCredentialWriteGeneration(credentialGates.linuxdo);
    const queue = browserSessionRef.current.queues.linuxdo;
    if (queue.active) queue.cancel(queue.active.id, '账号页面交接，请求已取消');
  }, [browserSessionRef, credentialGates]);

  const browserReads = useMemo(() => {
    const createBrowserFetcher =
      (source: BrowserSource): Fetcher =>
      (input, init) => {
        const url = String(input);
        const accepts = source === 'nodeseek' ? isNodeSeekRequestUrl : isLinuxDoRequestUrl;
        if (!accepts(url)) return defaultFetcher(input, init);
        return new Promise<Response>((resolve, reject) => {
          const { commitBeforeSend } = prepareDeferredRequestToSend(init);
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
            id: ++browserFetchIds.current[source],
            url,
            userAgent: requestHeaderValue(init?.headers, 'User-Agent'),
            diagnosticTrace,
            diagnosticOwnsTrace: !inheritedTrace,
            resolve,
            reject: (error) => {
              finishBrowserFetchFailure(diagnosticTrace, !inheritedTrace, source, error);
              reject(error);
            },
            credentialGeneration: credentialGates[source].generation,
            browserFetchIntent,
            beforeSend: commitBeforeSend,
            abortSignal: init?.signal || undefined
          };
          browserSessionRef.current.queues[source].enqueue(request);
        });
      };
    const allowWebViewFallback = networkReads?.allowWebViewFallback;
    const nodeSeek = createNodeSeekWebViewFallbackFetcher({
      allowWebViewFallback,
      defaultFetcher,
      recoveryThreshold: nodeSeekRecoveryThreshold,
      recoverReadChannel: (generation, trace) => recoverReadNetworkRuntime('nodeseek', generation, { trace }),
      webViewFetcher: createBrowserFetcher('nodeseek')
    });
    const forum = createLinuxDoWebViewFallbackFetcher({
      allowWebViewFallback,
      defaultFetcher: nodeSeek,
      recoverReadChannel: (generation, trace) => recoverReadNetworkRuntime('linuxdo', generation, { trace }),
      webViewFetcher: createBrowserFetcher('linuxdo')
    });
    const bind =
      (fetcher: Fetcher): Fetcher =>
      async (input, init) => {
        const lifetime = browserSessionRef.current.lifetime.signal;
        const method = (init?.method ?? 'GET').toUpperCase();
        const route = networkReads && (method === 'GET' || method === 'HEAD') ? await networkReads.signal() : undefined;
        const owned = withRequestBeforeSend(fetcher, () => {
          if (lifetime.aborted || route?.aborted) throw new RequestCanceledError();
        });
        if (!route) return owned(input, init);
        const eligible = withForumSourceReadEligibility(owned, () => !route.aborted);
        return withAbortableTimeout((signal) => eligible(input, { ...init, signal }), {
          signal: init?.signal,
          scopeSignal: route,
          deferAbortCleanup: requestBodyCleanup(init)
        });
      };
    return {
      forumFetchWithWebViewFallback: bind(forum),
      nodeSeekFetchWithWebViewFallback: bind(nodeSeek)
    };
  }, [browserSessionRef, credentialGates, defaultFetcher, networkReads, nodeSeekRecoveryThreshold]);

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

  const clearManagedLoginCredentials = useCallback(
    async (source: SessionSite, isAccountCurrent: () => boolean) => {
      const trace = beginDiagnosticTrace('credential', 'clear', { source });
      const gate = credentialGates[source];
      const sessionEpoch = forumSessionEpochsRef.current[source];
      const generation = gate.generation + 1;
      const isCurrent = () =>
        isCredentialWriteCurrent(gate, generation) &&
        forumSessionEpochsRef.current[source] === sessionEpoch &&
        isAccountCurrent();
      const finishStale = () => {
        finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
        return false;
      };
      try {
        if (!isAccountCurrent()) return finishStale();
        const cleared = await replaceCredentialWrite(gate, async () => {
          if (!isCurrent()) return false;
          await clearManagedLoginCookies(source, undefined, trace);
          return isCurrent();
        });
        if (!cleared || !isCurrent()) return finishStale();
        const legacyKeys = legacyCookieSnapshotKeys(source);
        const [cleanup] = await Promise.all([
          Promise.allSettled(legacyKeys.map((key) => SecureStore.deleteItemAsync(key))),
          refreshAnonymousUserAgent(source, isCurrent)
        ]);
        if (!isCurrent()) return finishStale();
        const legacyCleanupFailed = cleanup.some((result) => result.status === 'rejected');
        finishDiagnosticTrace(trace, legacyCleanupFailed ? 'partial' : 'success', {
          source,
          ...(legacyCleanupFailed ? { reason: 'storage_error' } : {})
        });
        if (legacyCleanupFailed) {
          notify('登录 Cookie 已清除，但旧版本机快照清理未完成。');
        }
        return true;
      } catch (error) {
        if (!isCurrent()) return finishStale();
        finishDiagnosticTrace(trace, 'failure', {
          source,
          reason: normalizeDiagnosticReason(error)
        });
        throw error;
      }
    },
    [credentialGates, forumSessionEpochsRef, notify, refreshAnonymousUserAgent]
  );

  const clearManagedLoginState = useCallback(
    async (site: SessionSite, isCurrent: () => boolean) => {
      try {
        if (!(await clearManagedLoginCredentials(site, isCurrent)) || !isCurrent()) return false;
      } catch (error) {
        if (isCurrent()) {
          const message = `${sourceCatalog[site].label} 登录清理未完成，请重试。`;
          dispatchSiteSessionEvent({ type: 'check-failed', site, message });
        }
        throw error;
      }
      return dispatchSiteSessionEvent({ type: 'cleared', site });
    },
    [clearManagedLoginCredentials, dispatchSiteSessionEvent]
  );

  return {
    cancelLinuxDoBrowserHandoff,
    clearManagedLoginState,
    clearManagedLoginCredentials,
    commitAccountStatusChange,
    completeLinuxDoBrowserFetch,
    completeNodeSeekBrowserFetch,
    ...browserQueueControls,
    ...browserReads,
    forumSessionEpochs,
    hiddenBrowserFetchRequests: {
      linuxDo: linuxDoBrowserFetchRequest,
      nodeSeek: nodeSeekBrowserFetchRequest
    },
    markLinuxDoBrowserFetchHttpError,
    updateLinuxDoSession,
    updateNodeSeekSession
  };
}
