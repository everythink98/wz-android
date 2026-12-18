import type { ForumReadOperation } from '@/domain/forum/readPlan';
import { REQUEST_CANCELED_MESSAGE, type Fetcher } from '@/platform/network/request';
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

export type TopicRecovery = {
  retainResponse: () => boolean;
  canRetryInterruption: (error: unknown) => boolean;
};

export type ReadAttempt = {
  requests: ReadAttemptRequests;
  interruptedRequests: Set<unknown>;
  retryOwner: 'gateway' | 'source';
};

function observeReadRequest(requests: ReadAttemptRequests, request: 'foreground-read' | 'unsafe'): ReadAttemptRequests {
  if (request === 'foreground-read')
    return requests === 'unsafe-only' || requests === 'mixed' ? 'mixed' : 'foreground-read';
  return requests === 'foreground-read' || requests === 'mixed' ? 'mixed' : 'unsafe-only';
}

export function withManagedReadIntent(fetcher: Fetcher, operation: ForumReadOperation, attempt?: ReadAttempt): Fetcher {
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
        (error.name === 'AbortError' ||
          error.message === REQUEST_CANCELED_MESSAGE ||
          (error instanceof TypeError && error.message === 'Network request failed'))
      )
        attempt.interruptedRequests.add(error);
      throw error;
    });
  };
}
