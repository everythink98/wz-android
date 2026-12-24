import { DEFAULT_REQUEST_TIMEOUT_MS, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { isNodeSeekChallengeResponse, parseNodeSeekPageDocument } from './protocol';
import { beginDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { fetchWebViewFallback } from '@/sources/webViewFallback';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { browserFetchIntentFromInit, type BrowserFallbackPolicy } from '@/platform/network/browserFetchIntent';
import { canContainCloudflareChallengePage } from '@/platform/network/cloudflareChallenge';
import { currentReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { hasNodeSeekAccountEvidence, nodeSeekCurrentUserFromConfig } from './userParser';
import {
  forumRecoveryDiagnosticFields,
  recordForumRecoveryDecision,
  registerForumReadResponseEvidence
} from '@/sources/forumSourceReadAttempt';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';

const NODESEEK_DIRECT_FETCH_TIMEOUT_MS = 8000;
const NODESEEK_DIRECT_FETCH_TIMEOUT_MESSAGE = 'NodeSeek direct fetch timeout';

type NodeSeekEvidenceWindow = Readonly<{
  epoch: number;
  latestConfirmedDirectOrdinal: number;
}>;

type NodeSeekRecoveringEvidence = {
  phase: 'recovering';
  window: NodeSeekEvidenceWindow;
  qualifiedCount: number;
};

type NodeSeekRecoveryEvidence =
  { phase: 'collecting'; window: NodeSeekEvidenceWindow; qualifiedCount: number } | NodeSeekRecoveringEvidence;

export function isNodeSeekRequestUrl(input: string) {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password && isNodeSeekHost(url.hostname);
  } catch {
    return false;
  }
}

export function isNodeSeekBrowserRequestPair(input: string, initialRequestUrl: string) {
  return isNodeSeekRequestUrl(initialRequestUrl) && isNodeSeekRequestUrl(input);
}

async function fetchNodeSeekDirectly(
  defaultFetcher: Fetcher,
  input: string,
  init: RequestInit | undefined,
  canRetry: boolean
) {
  return withAbortableTimeout(
    async (signal) => {
      const response = await defaultFetcher(input, { ...init, signal });
      const inspectHtml = canContainCloudflareChallengePage(response.headers);
      const text = inspectHtml ? await response.clone().text() : '';
      const document = inspectHtml ? parseNodeSeekPageDocument(text, response) : undefined;
      return { response, text, document };
    },
    {
      signal: init?.signal,
      timeoutMs: canRetry ? NODESEEK_DIRECT_FETCH_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS,
      timeoutError: () => new Error(NODESEEK_DIRECT_FETCH_TIMEOUT_MESSAGE)
    }
  );
}

export function createNodeSeekWebViewFallbackFetcher({
  allowWebViewFallback = () => true,
  defaultFetcher = fetch,
  readNetworkRuntimeGeneration = currentReadNetworkRuntimeGeneration,
  recoveryThreshold = 1,
  recoverReadChannel,
  webViewFetcher
}: {
  allowWebViewFallback?: BrowserFallbackPolicy;
  defaultFetcher?: Fetcher;
  readNetworkRuntimeGeneration?: () => number;
  recoveryThreshold?: number;
  recoverReadChannel?: (expectedGeneration: number, trace: DiagnosticTrace) => Promise<unknown>;
  webViewFetcher: Fetcher;
}): Fetcher {
  const threshold = Math.max(1, Math.min(5, Math.round(recoveryThreshold)));
  let recoveryEvidence: NodeSeekRecoveryEvidence = {
    phase: 'collecting',
    window: { epoch: 0, latestConfirmedDirectOrdinal: 0 },
    qualifiedCount: 0
  };
  let requestOrdinal = 0;
  const settleRecovery = (owner: NodeSeekRecoveringEvidence, outcome: 'succeeded' | 'failed') => {
    if (recoveryEvidence.phase !== 'recovering' || recoveryEvidence !== owner) return;
    recoveryEvidence = {
      phase: 'collecting',
      window: owner.window,
      qualifiedCount: outcome === 'succeeded' ? 0 : owner.qualifiedCount
    };
  };
  const recordQualifiedFallback = async (
    reason: 'timeout' | 'network_error',
    ordinal: number,
    expectedWindow: NodeSeekEvidenceWindow,
    expectedGeneration: number,
    diagnosticFields: DiagnosticFields
  ) => {
    const current = recoveryEvidence;
    const fields = {
      ...diagnosticFields,
      evidenceKind: 'fallback',
      ordinal,
      generation: expectedGeneration,
      evidenceEpoch: current.window.epoch,
      threshold
    } as const;
    if (expectedWindow !== current.window || ordinal <= current.window.latestConfirmedDirectOrdinal) {
      recordForumRecoveryDecision('nodeseek', 'superseded', fields);
      return;
    }
    if (!recoverReadChannel) {
      recordForumRecoveryDecision('nodeseek', 'unavailable', fields);
      return;
    }
    const qualifiedCount = current.qualifiedCount + 1;
    if (qualifiedCount < threshold) {
      recoveryEvidence = { phase: 'collecting', window: current.window, qualifiedCount };
      recordForumRecoveryDecision('nodeseek', 'threshold', { ...fields, qualifiedCount });
      return;
    }
    recordForumRecoveryDecision('nodeseek', 'commit', { ...fields, qualifiedCount });
    const recovering: NodeSeekRecoveringEvidence = {
      phase: 'recovering',
      window: { ...current.window, epoch: current.window.epoch + 1 },
      qualifiedCount
    };
    recoveryEvidence = recovering;
    const trace = beginDiagnosticTrace('network', 'rotate-read-runtime', {
      ...diagnosticFields,
      source: 'nodeseek',
      reason
    });
    try {
      await recoverReadChannel(expectedGeneration, trace);
      settleRecovery(recovering, 'succeeded');
    } catch (error) {
      settleRecovery(recovering, 'failed');
      recordForumRecoveryDecision('nodeseek', 'failed', { ...fields, reason: normalizeDiagnosticReason(error) });
      // Native owns the terminal event once the trace crosses the bridge.
    }
  };
  return async (input, init) => {
    const recoveryFields = forumRecoveryDiagnosticFields(init);
    const url = String(input);
    const method = String(init?.method || 'GET').toUpperCase();
    const isIdempotentRead = method === 'GET' || method === 'HEAD';
    const ordinal = ++requestOrdinal;
    const owner = browserFetchIntentFromInit(init)?.owner;
    const accountProbe = owner === 'account' || owner === 'account-overview';
    if (!isNodeSeekRequestUrl(url)) {
      return defaultFetcher(input, init);
    }
    if (!isIdempotentRead) return defaultFetcher(input, init);
    const requestStartGeneration = readNetworkRuntimeGeneration();
    let direct: Awaited<ReturnType<typeof fetchNodeSeekDirectly>>;
    try {
      direct = await fetchNodeSeekDirectly(defaultFetcher, url, init, allowWebViewFallback(url, 'transport'));
    } catch (error) {
      if (!init?.signal?.aborted && allowWebViewFallback(url, 'transport')) {
        const diagnosticReason = normalizeDiagnosticReason(error);
        const reason = diagnosticReason === 'unknown' ? 'network_error' : diagnosticReason;
        const fallbackResponse = await fetchWebViewFallback(webViewFetcher, url, init, { source: 'nodeseek', reason });
        if (fallbackResponse.ok && (reason === 'timeout' || reason === 'network_error')) {
          const expectedWindow = recoveryEvidence.window;
          registerForumReadResponseEvidence(init, fallbackResponse, {
            commit: () =>
              recordQualifiedFallback(reason, ordinal, expectedWindow, requestStartGeneration, recoveryFields),
            kind: 'fallback',
            ordinal,
            source: 'nodeseek'
          });
        }
        return fallbackResponse;
      }
      throw error;
    }
    const { response, text, document } = direct;
    const challenge = isNodeSeekChallengeResponse(response, text, url, document);
    const missingAccount =
      !challenge &&
      accountProbe &&
      response.ok &&
      document &&
      !(owner === 'account-overview'
        ? nodeSeekCurrentUserFromConfig(document.embedded)
        : hasNodeSeekAccountEvidence(document, response.url || url));
    if ((challenge || missingAccount) && allowWebViewFallback(url, 'response')) {
      return fetchWebViewFallback(webViewFetcher, url, init, {
        source: 'nodeseek',
        reason: challenge ? 'verification_required' : 'invalid_response',
        evidence: { status: response.status }
      });
    }
    if (response.ok && !challenge) {
      registerForumReadResponseEvidence(init, response, {
        commit: async () => {
          if (ordinal > recoveryEvidence.window.latestConfirmedDirectOrdinal) {
            const window = { epoch: recoveryEvidence.window.epoch + 1, latestConfirmedDirectOrdinal: ordinal };
            recoveryEvidence = { phase: 'collecting', window, qualifiedCount: 0 };
            recordForumRecoveryDecision('nodeseek', 'direct-reset', {
              ...recoveryFields,
              evidenceKind: 'direct',
              ordinal,
              evidenceEpoch: window.epoch,
              generation: requestStartGeneration
            });
          }
        },
        kind: 'direct',
        ordinal,
        source: 'nodeseek'
      });
    }
    return response;
  };
}
