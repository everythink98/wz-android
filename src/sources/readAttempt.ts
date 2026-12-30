import type { TopicRecovery } from './readContract';
import type { Source } from '@/domain/forum/models';
import {
  runForumSourceReadAttempt,
  withForumSourceReadEligibility,
  type DeferReadRecovery
} from './forumSourceReadAttempt';
import type { ReadOwner } from './readSession';
import { beginDiagnosticTrace, markDiagnosticStage, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { recoverReadNetworkRuntime } from '@/platform/network/networkProxy';
import { isNetworkRequestFailure } from '@/platform/network/errors';
import { currentReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import type { ForumReadOperation } from '@/domain/forum/readPlan';
import {
  RequestCanceledError,
  RequestTimeoutError,
  withRequestBeforeSend,
  type Fetcher
} from '@/platform/network/request';
import {
  browserFetchIntentFromInit,
  withBrowserFetchIntent,
  type BrowserFetchIntent
} from '@/platform/network/browserFetchIntent';

const browserFetchOwnerByReadOperation: Record<ForumReadOperation, BrowserFetchIntent['owner']> = {
  'account-data': 'user',
  categories: 'feed',
  emoji: 'topic',
  'interaction-config': 'topic',
  feed: 'feed',
  level: 'user',
  replies: 'topic',
  reply: 'topic',
  search: 'search',
  'search-tags': 'search',
  'search-users': 'search',
  'semantic-search': 'search',
  topic: 'topic',
  'topic-creation-context': 'topic',
  'topic-edit-context': 'topic',
  'user-profile': 'user',
  'user-resolution': 'user'
};

type ReadAttemptRequests = 'none' | 'foreground-read' | 'unsafe-only' | 'mixed';

type ReadAttempt = {
  requests: ReadAttemptRequests;
  interruptedRequests: Set<unknown>;
};

function observeReadRequest(requests: ReadAttemptRequests, request: 'foreground-read' | 'unsafe'): ReadAttemptRequests {
  if (request === 'foreground-read')
    return requests === 'unsafe-only' || requests === 'mixed' ? 'mixed' : 'foreground-read';
  return requests === 'foreground-read' || requests === 'mixed' ? 'mixed' : 'unsafe-only';
}

function withManagedReadIntent(fetcher: Fetcher, operation: ForumReadOperation, attempt?: ReadAttempt): Fetcher {
  const defaultIntent: BrowserFetchIntent = {
    owner: browserFetchOwnerByReadOperation[operation],
    priority: 'foreground'
  };
  return (input, init) => {
    const existingIntent = browserFetchIntentFromInit(init);
    const ownedInit = existingIntent ? init : withBrowserFetchIntent(init || {}, defaultIntent);
    if (!attempt) return fetcher(input, ownedInit);
    const method = String(init?.method || 'GET').toUpperCase();
    const intent = existingIntent || defaultIntent;
    const request =
      (method !== 'GET' && method !== 'HEAD') || intent.owner === 'write' || intent.priority !== 'foreground'
        ? 'unsafe'
        : 'foreground-read';
    attempt.requests = observeReadRequest(attempt.requests, request);
    return fetcher(input, ownedInit).catch((error: unknown) => {
      if (
        request === 'foreground-read' &&
        error instanceof Error &&
        (error.name === 'AbortError' || error instanceof RequestCanceledError || isNetworkRequestFailure(error))
      )
        attempt.interruptedRequests.add(error);
      throw error;
    });
  };
}

export type ReadTransport = {
  fetcher: Fetcher;
  topicRecovery?: TopicRecovery;
};

function sourceUsesDirectTimeoutRecovery(source: Source) {
  return source === 'v2ex' || source === 'yaohuo';
}

// A retained partial response transfers the one retry to its site. Neither an
// unsafe request nor a replay receives a fresh gateway retry.
export async function runReadAttempts<T>(
  source: Source,
  readOperation: ForumReadOperation,
  trace: DiagnosticTrace,
  operationFetcher: Fetcher,
  eligible: () => boolean,
  generationAtSend: () => number,
  execute: (transport: ReadTransport) => Promise<T>,
  owner: ReadOwner,
  defer?: DeferReadRecovery
): Promise<T> {
  const own = (fetcher: Fetcher, attempt?: ReadAttempt) => {
    const guarded = withRequestBeforeSend(fetcher, () => {
      if (!eligible()) throw new RequestCanceledError();
    });
    const managed = withManagedReadIntent(withDiagnosticFetcher(trace, guarded), readOperation, attempt);
    return withForumSourceReadEligibility(managed, eligible);
  };
  // A provider in a combined page has its own bounded attempt and recovery.
  // Retrying it here would give the same site a second transport budget.
  if (owner === 'provider')
    return runForumSourceReadAttempt(source, own(operationFetcher), (fetcher) => execute({ fetcher }), eligible, defer);
  const first: ReadAttempt = { requests: 'none', interruptedRequests: new Set() };
  let retained = false;
  const interruptedByRotation = (error: unknown) =>
    (first.interruptedRequests.has(error) ||
      (error instanceof RequestCanceledError && first.interruptedRequests.has(error.cause))) &&
    currentReadNetworkRuntimeGeneration(source) > generationAtSend() &&
    first.requests === 'foreground-read';

  const topicRecovery = (attempt?: ReadAttempt): TopicRecovery => ({
    retainResponse() {
      if (!attempt || !eligible()) return false;
      retained = true;
      return true;
    },
    canRetryInterruption: (error) => !!attempt && retained && interruptedByRotation(error) && eligible()
  });

  function run(attempt?: ReadAttempt) {
    const send = (fetcher: Fetcher) =>
      execute({
        fetcher: own(fetcher, attempt),
        ...(source === 'v2ex' && readOperation === 'topic' && { topicRecovery: topicRecovery(attempt) })
      });
    return source === 'linuxdo' || source === 'nodeseek'
      ? runForumSourceReadAttempt(source, operationFetcher, send, eligible, defer)
      : send(operationFetcher);
  }

  try {
    return await run(first);
  } catch (error) {
    const expectedGeneration = generationAtSend();
    const { requests } = first;
    const generationAfterFailure = currentReadNetworkRuntimeGeneration();
    const recoveryEligible = !retained && eligible();
    const retryAfterRotation = recoveryEligible && interruptedByRotation(error);
    const recoverAfterTimeout =
      !retryAfterRotation &&
      error instanceof RequestTimeoutError &&
      sourceUsesDirectTimeoutRecovery(source) &&
      requests === 'foreground-read' &&
      recoveryEligible;
    markDiagnosticStage(trace, 'guard', {
      source,
      state: retryAfterRotation || recoverAfterTimeout ? 'recovery-qualified' : 'recovery-skipped',
      recoveryDecision:
        retryAfterRotation || recoverAfterTimeout ? 'commit' : recoveryEligible ? 'rejected' : 'ineligible',
      reason: normalizeDiagnosticReason(error),
      previousGeneration: expectedGeneration,
      generation: generationAfterFailure,
      hasContentRequest: requests === 'foreground-read' || requests === 'mixed',
      isReplayable: requests === 'none' || requests === 'foreground-read',
      isEligible: recoveryEligible
    });
    if (!retryAfterRotation && !recoverAfterTimeout) {
      throw error;
    }
    if (recoverAfterTimeout) {
      const recoveryTrace = beginDiagnosticTrace('network', 'rotate-read-runtime', {
        source,
        parentTraceId: trace.traceId,
        generation: expectedGeneration,
        reason: 'timeout'
      });
      try {
        await recoverReadNetworkRuntime(source, expectedGeneration, { trace: recoveryTrace });
      } catch (recoveryError) {
        markDiagnosticStage(trace, 'guard', {
          source,
          state: 'recovery-failed',
          recoveryDecision: 'failed',
          reason: normalizeDiagnosticReason(recoveryError),
          generation: currentReadNetworkRuntimeGeneration()
        });
        if (currentReadNetworkRuntimeGeneration() <= expectedGeneration) {
          throw error;
        }
      }
    }
    if (!eligible()) {
      throw new RequestCanceledError();
    }
    const generation = currentReadNetworkRuntimeGeneration();
    markDiagnosticStage(trace, 'transport', {
      source,
      channel: 'direct',
      state: 'retry',
      reason: recoverAfterTimeout ? 'timeout' : 'runtime_rotation',
      retryCount: 1,
      generation
    });
    return run();
  }
}
