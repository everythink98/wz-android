import {
  canContainCloudflareChallengePage,
  cloudflareChallengeDiagnostics,
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError,
  responseRetryAfterMs
} from '@/platform/network/cloudflareChallenge';
import { browserFetchIntentFromInit, type BrowserFallbackPolicy } from '@/platform/network/browserFetchIntent';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  requestBodyCleanup,
  withAbortableTimeout,
  type Fetcher
} from '@/platform/network/request';
import { beginDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { fetchWebViewFallback } from '@/sources/webViewFallback';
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

type DirectRead = { response: Response; challenge?: LinuxDoChallengeEvidence; detachAbort?: () => void };

class LinuxDoDirectFetchTimeoutError extends Error {}

async function fetchLinuxDoDirectly(
  defaultFetcher: Fetcher,
  input: string,
  init: RequestInit | undefined,
  get: boolean,
  allowWebViewFallback: BrowserFallbackPolicy
): Promise<DirectRead> {
  const hasFallback = get && allowWebViewFallback(input, 'transport');
  const registerBodyCleanup = requestBodyCleanup(init);
  let detachAbort: (() => void) | undefined;
  const direct = await withAbortableTimeout(
    async (signal) => {
      const response = await defaultFetcher(input, { ...init, signal });
      const direct = { response };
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

export function createLinuxDoWebViewFallbackFetcher({
  allowWebViewFallback = () => true,
  defaultFetcher = fetch,
  readNetworkRuntimeGeneration = currentReadNetworkRuntimeGeneration,
  recoverReadChannel,
  webViewFetcher
}: {
  allowWebViewFallback?: BrowserFallbackPolicy;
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
    if (
      (method !== 'GET' && method !== 'HEAD') ||
      !isLinuxDoRequestUrl(url) ||
      new URL(url).origin === LINUXDO_CREDIT_URL
    )
      return defaultFetcher(input, init);
    const requestStartGeneration = readNetworkRuntimeGeneration();
    let direct: DirectRead;
    try {
      direct = await fetchLinuxDoDirectly(defaultFetcher, url, init, method === 'GET', allowWebViewFallback);
    } catch (error) {
      if (method !== 'GET' || init?.signal?.aborted || !allowWebViewFallback(url, 'transport')) throw error;
      const intent = browserFetchIntentFromInit(init);
      const timeout = error instanceof LinuxDoDirectFetchTimeoutError;
      if (
        !timeout &&
        (url !== LINUXDO_CURRENT_SESSION_URL ||
          intent?.owner !== 'account' ||
          intent.priority !== 'background' ||
          normalizeDiagnosticReason(error) !== 'network_error')
      )
        throw error;
      const reason = timeout ? 'timeout' : 'network_error';
      const response = await fetchWebViewFallback(webViewFetcher, url, init, { source: 'linuxdo', reason });
      if (response.ok) {
        const expectedWindow = evidenceWindow;
        registerForumReadResponseEvidence(init, response, {
          commit: () =>
            recordQualifiedReadFallback(reason, ordinal, expectedWindow, requestStartGeneration, recoveryFields),
          kind: 'fallback',
          ordinal,
          source: 'linuxdo'
        });
      }
      return response;
    }
    const { response, challenge, detachAbort } = direct;
    if (method !== 'GET') return response;
    if (challenge) {
      if (!allowWebViewFallback(url, 'response')) return response;
      detachAbort?.();
      void response.body?.cancel().catch(() => undefined);
      try {
        return await fetchWebViewFallback(webViewFetcher, url, init, {
          source: 'linuxdo',
          reason: 'verification_required',
          evidence: challenge
        });
      } catch (error) {
        const cause = normalizeDiagnosticReason(error);
        if (
          (typeof error === 'object' &&
            error !== null &&
            'reason' in error &&
            (error.reason === 'private-access-stale' || error.reason === 'source-disabled')) ||
          cause === 'canceled' ||
          cause === 'stale' ||
          cause === 'superseded' ||
          (error instanceof LinuxDoHiddenBrowserFailureError && error.reason === 'content-too-large')
        )
          throw error;
        throw Object.assign(new LinuxDoCloudflareError(response), challenge);
      }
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
