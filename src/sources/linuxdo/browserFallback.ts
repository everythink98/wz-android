import {
  canContainCloudflareChallengePage,
  cloudflareChallengeDiagnostics,
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError,
  responseRetryAfterMs
} from '@/platform/network/cloudflareChallenge';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import {
  cancelRequestTimeoutForFallback,
  DEFAULT_REQUEST_TIMEOUT_MS,
  requestBodyCleanup,
  withAbortableTimeout,
  type Fetcher
} from '@/platform/network/request';
import {
  beginDiagnosticTrace,
  diagnosticTraceForRequest,
  diagnosticRequestFields,
  finishDiagnosticTrace,
  markDiagnosticStage
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { currentReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import {
  forumRecoveryDiagnosticFields,
  recordForumRecoveryDecision,
  registerForumReadResponseEvidence
} from '@/sources/forumSourceReadAttempt';
import { LINUXDO_BASE_URL } from './protocol';
import { linuxDoSubscription } from './preloadedData';
import { LINUXDO_CREDIT_URL } from './credit';

export type LinuxDoHiddenBrowserFailureReason =
  'content-too-large' | 'unreadable' | 'script-error' | 'network' | 'renderer' | 'canceled' | 'stale';

const LINUXDO_CURRENT_SESSION_URL = `${LINUXDO_BASE_URL}/session/current.json`;
const LINUXDO_DIRECT_FETCH_TIMEOUT_MS = 8_000;

type LinuxDoEvidenceWindow = Readonly<
  { kind: 'unconfirmed'; epoch: number } | { kind: 'direct-confirmed'; epoch: number; ordinal: number }
>;

type LinuxDoChallengeEvidence = ReturnType<typeof cloudflareChallengeDiagnostics>;

type LinuxDoReadTransport =
  | { channel: 'direct'; response: Response; challenge?: LinuxDoChallengeEvidence; detachAbort?: () => void }
  | { channel: 'webview'; response: Response };

class LinuxDoDirectFetchTimeoutError extends Error {}

async function fetchLinuxDoDirectly(
  defaultFetcher: Fetcher,
  input: string,
  init: RequestInit | undefined,
  get: boolean,
  allowWebViewFallback: (url: string) => boolean
): Promise<LinuxDoReadTransport> {
  const hasFallback = get && allowWebViewFallback(input);
  const registerBodyCleanup = requestBodyCleanup(init);
  let detachAbort: (() => void) | undefined;
  const direct = await withAbortableTimeout(
    async (signal) => {
      const response = await defaultFetcher(input, { ...init, signal });
      const direct = { channel: 'direct', response } as const;
      if (!get || response.status === 429 || (!response.ok && (responseRetryAfterMs(response.headers) ?? 0) > 0))
        return direct;
      if (isCloudflareChallengeResponse(response)) {
        return { ...direct, challenge: cloudflareChallengeDiagnostics(response) };
      }
      if (!canContainCloudflareChallengePage(response.headers)) return direct;
      const bodyText = await response.clone().text();
      const embeddedTurnstile =
        input === LINUXDO_BASE_URL + '/latest' &&
        browserFetchIntentFromInit(init)?.owner === 'feed' &&
        /cf-turnstile/i.test(bodyText) &&
        !!linuxDoSubscription(response, bodyText);
      return isCloudflareChallengeResponse({
        status: response.status,
        headers: response.headers,
        bodyText,
        embeddedTurnstile
      })
        ? { ...direct, challenge: cloudflareChallengeDiagnostics(response, bodyText) }
        : direct;
    },
    {
      signal: init?.signal,
      timeoutMs: hasFallback ? LINUXDO_DIRECT_FETCH_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS,
      deferAbortCleanup:
        registerBodyCleanup &&
        ((cleanup) => {
          detachAbort = cleanup;
          registerBodyCleanup(cleanup);
        }),
      ...(hasFallback
        ? { timeoutError: () => new LinuxDoDirectFetchTimeoutError('linux.do direct fetch timeout') }
        : {})
    }
  );
  return { ...direct, detachAbort };
}

export class LinuxDoHiddenBrowserFailureError extends Error {
  constructor(
    public readonly reason: LinuxDoHiddenBrowserFailureReason,
    message: string
  ) {
    super(message);
  }
}

export function isLinuxDoRequestUrl(input: string) {
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' && !url.username && !url.password && (host === 'linux.do' || host.endsWith('.linux.do'))
    );
  } catch {
    return false;
  }
}

export function isLinuxDoBrowserRequestPair(input: string, initialRequestUrl: string) {
  return isLinuxDoRequestUrl(initialRequestUrl) && isLinuxDoRequestUrl(input);
}

async function fetchLinuxDoThroughWebView(
  webViewFetcher: Fetcher,
  url: string,
  init: RequestInit | undefined,
  directResponse: Response,
  evidence: LinuxDoChallengeEvidence
) {
  void directResponse.body?.cancel().catch(() => undefined);
  const challenge = Object.assign(new LinuxDoCloudflareError(directResponse), evidence);
  const inheritedTrace = diagnosticTraceForRequest(init);
  const trace =
    inheritedTrace ||
    beginDiagnosticTrace('source', 'transport-fallback', {
      source: 'linuxdo',
      reason: 'verification_required'
    });
  markDiagnosticStage(trace, 'transport', {
    ...diagnosticRequestFields(init),
    source: 'linuxdo',
    channel: 'direct',
    state: 'fallback',
    reason: 'verification_required',
    ...evidence
  });
  return fetchTracedLinuxDoWebView(webViewFetcher, url, init, { trace, ownsTrace: !inheritedTrace, challenge });
}

async function fetchLinuxDoWebViewOnly(
  webViewFetcher: Fetcher,
  url: string,
  init?: RequestInit,
  directFailure?: { owner?: 'account'; reason: 'network_error' | 'timeout' }
) {
  const inheritedTrace = diagnosticTraceForRequest(init);
  const trace =
    inheritedTrace ||
    beginDiagnosticTrace('source', directFailure ? 'transport-fallback' : 'webview-transport', {
      source: 'linuxdo',
      channel: directFailure ? 'direct' : 'webview',
      ...directFailure
    });
  if (directFailure) {
    markDiagnosticStage(trace, 'transport', {
      ...diagnosticRequestFields(init),
      source: 'linuxdo',
      channel: 'direct',
      state: 'fallback',
      ...directFailure
    });
  }
  markDiagnosticStage(trace, 'transport', {
    ...diagnosticRequestFields(init),
    source: 'linuxdo',
    channel: 'webview',
    state: 'start',
    ...(directFailure ? { owner: directFailure.owner } : {})
  });
  return fetchTracedLinuxDoWebView(webViewFetcher, url, init, {
    trace,
    ownsTrace: !inheritedTrace,
    ownerFields: directFailure ? { owner: directFailure.owner } : {}
  });
}

async function fetchTracedLinuxDoWebView(
  webViewFetcher: Fetcher,
  url: string,
  init: RequestInit | undefined,
  {
    trace,
    ownsTrace,
    ownerFields = {},
    challenge
  }: {
    trace: DiagnosticTrace;
    ownsTrace: boolean;
    ownerFields?: { owner?: 'account' };
    challenge?: LinuxDoCloudflareError;
  }
) {
  try {
    cancelRequestTimeoutForFallback(init);
    const response = await webViewFetcher(url, init);
    markDiagnosticStage(trace, 'transport', {
      ...diagnosticRequestFields(init),
      source: 'linuxdo',
      channel: 'webview',
      state: 'finish',
      ...ownerFields,
      status: response.status
    });
    if (ownsTrace) {
      finishDiagnosticTrace(trace, response.ok ? 'success' : 'failure', {
        source: 'linuxdo',
        channel: 'webview',
        ...ownerFields,
        ...(response.ok ? {} : { reason: 'http_error' })
      });
    }
    return response;
  } catch (error) {
    const reason = normalizeDiagnosticReason(error);
    markDiagnosticStage(trace, 'transport', {
      ...diagnosticRequestFields(init),
      source: 'linuxdo',
      channel: 'webview',
      state: 'failure',
      reason,
      ...ownerFields
    });
    if (ownsTrace) {
      finishDiagnosticTrace(trace, reason === 'canceled' ? 'canceled' : 'failure', {
        source: 'linuxdo',
        channel: 'webview',
        reason,
        ...ownerFields
      });
    }
    if (
      !challenge ||
      (typeof error === 'object' &&
        error !== null &&
        'reason' in error &&
        (error.reason === 'private-access-stale' || error.reason === 'source-disabled')) ||
      reason === 'canceled' ||
      reason === 'stale' ||
      reason === 'superseded' ||
      (error instanceof LinuxDoHiddenBrowserFailureError && error.reason === 'content-too-large')
    ) {
      throw error;
    }
    throw challenge;
  }
}

export function createLinuxDoWebViewFallbackFetcher({
  allowWebViewFallback = () => true,
  defaultFetcher = fetch,
  readNetworkRuntimeGeneration = currentReadNetworkRuntimeGeneration,
  recoverReadChannel,
  webViewFetcher
}: {
  allowWebViewFallback?: (url: string) => boolean;
  defaultFetcher?: Fetcher;
  readNetworkRuntimeGeneration?: () => number;
  recoverReadChannel?: (expectedGeneration: number, trace: DiagnosticTrace) => Promise<unknown>;
  webViewFetcher: Fetcher;
}): Fetcher {
  let evidenceWindow: LinuxDoEvidenceWindow = { kind: 'unconfirmed', epoch: 0 };
  let requestOrdinal = 0;
  const recordQualifiedReadFallback = async (
    reason: 'network_error' | 'timeout',
    ordinal: number,
    expectedWindow: LinuxDoEvidenceWindow,
    expectedGeneration: number,
    diagnosticFields: DiagnosticFields
  ) => {
    const fields = {
      ...diagnosticFields,
      evidenceKind: 'fallback',
      ordinal,
      generation: expectedGeneration,
      evidenceEpoch: evidenceWindow.epoch
    } as const;
    if (
      expectedWindow !== evidenceWindow ||
      (evidenceWindow.kind === 'direct-confirmed' && ordinal <= evidenceWindow.ordinal)
    ) {
      recordForumRecoveryDecision('linuxdo', 'superseded', fields);
      return;
    }
    if (!recoverReadChannel) {
      recordForumRecoveryDecision('linuxdo', 'unavailable', fields);
      return;
    }
    recordForumRecoveryDecision('linuxdo', 'commit', fields);
    evidenceWindow = { ...evidenceWindow, epoch: evidenceWindow.epoch + 1 };
    const trace = beginDiagnosticTrace('network', 'rotate-read-runtime', {
      ...diagnosticFields,
      source: 'linuxdo',
      reason
    });
    try {
      await recoverReadChannel(expectedGeneration, trace);
    } catch (error) {
      recordForumRecoveryDecision('linuxdo', 'failed', { ...fields, reason: normalizeDiagnosticReason(error) });
      // Native owns the terminal event once the trace crosses the bridge.
    }
  };
  return async (input, init) => {
    const recoveryFields = forumRecoveryDiagnosticFields(init);
    const url = String(input);
    const method = String(init?.method || 'GET').toUpperCase();
    const ordinal = ++requestOrdinal;
    // Credit owns its request deadline and visible verification.
    const isIdempotentRead =
      (method === 'GET' || method === 'HEAD') && isLinuxDoRequestUrl(url) && new URL(url).origin !== LINUXDO_CREDIT_URL;
    const requestStartGeneration = readNetworkRuntimeGeneration();
    let transport: LinuxDoReadTransport;
    try {
      transport = isIdempotentRead
        ? await fetchLinuxDoDirectly(defaultFetcher, url, init, method === 'GET', allowWebViewFallback)
        : { channel: 'direct', response: await defaultFetcher(input, init) };
    } catch (error) {
      if (
        error instanceof LinuxDoDirectFetchTimeoutError &&
        method === 'GET' &&
        !init?.signal?.aborted &&
        allowWebViewFallback(url)
      ) {
        const response = await fetchLinuxDoWebViewOnly(webViewFetcher, url, init, { reason: 'timeout' });
        transport = { channel: 'webview', response };
        if (response.ok) {
          const expectedWindow = evidenceWindow;
          registerForumReadResponseEvidence(init, response, {
            commit: () =>
              recordQualifiedReadFallback('timeout', ordinal, expectedWindow, requestStartGeneration, recoveryFields),
            kind: 'fallback',
            ordinal,
            source: 'linuxdo'
          });
        }
      } else {
        const intent = browserFetchIntentFromInit(init);
        if (
          url === LINUXDO_CURRENT_SESSION_URL &&
          method === 'GET' &&
          intent?.owner === 'account' &&
          intent.priority === 'background' &&
          normalizeDiagnosticReason(error) === 'network_error' &&
          allowWebViewFallback(url)
        ) {
          const fallbackResponse = await fetchLinuxDoWebViewOnly(webViewFetcher, url, init, {
            owner: 'account',
            reason: 'network_error'
          });
          if (fallbackResponse.ok) {
            const expectedWindow = evidenceWindow;
            registerForumReadResponseEvidence(init, fallbackResponse, {
              commit: () =>
                recordQualifiedReadFallback(
                  'network_error',
                  ordinal,
                  expectedWindow,
                  requestStartGeneration,
                  recoveryFields
                ),
              kind: 'fallback',
              ordinal,
              source: 'linuxdo'
            });
          }
          return fallbackResponse;
        }
        throw error;
      }
    }
    const { response } = transport;
    if (
      transport.channel === 'webview' ||
      !isIdempotentRead ||
      method !== 'GET' ||
      response.status === 429 ||
      (!response.ok && (responseRetryAfterMs(response.headers) ?? 0) > 0)
    ) {
      return response;
    }
    if (transport.challenge) {
      if (!allowWebViewFallback(url)) return response;
      transport.detachAbort?.();
      return fetchLinuxDoThroughWebView(webViewFetcher, url, init, response, transport.challenge);
    }
    if (response.ok) {
      registerForumReadResponseEvidence(init, response, {
        commit: async () => {
          if (evidenceWindow.kind === 'unconfirmed' || ordinal > evidenceWindow.ordinal) {
            evidenceWindow = { kind: 'direct-confirmed', epoch: evidenceWindow.epoch + 1, ordinal };
            recordForumRecoveryDecision('linuxdo', 'direct-reset', {
              ...recoveryFields,
              evidenceKind: 'direct',
              ordinal,
              evidenceEpoch: evidenceWindow.epoch,
              generation: requestStartGeneration
            });
          }
        },
        kind: 'direct',
        ordinal,
        source: 'linuxdo'
      });
    }
    return response;
  };
}
