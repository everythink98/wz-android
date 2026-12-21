import type { Topic, TopicDetail } from '@/domain/forum/models';
import { isTopicAccessNotice } from './topicOpeningPresentation';

export function topicEntryVisibility(topic: Topic, detail?: TopicDetail | null) {
  if (topic.isPrivateMessage || detail?.isPrivateMessage || detail?.postType === 4) return { kind: 'private' } as const;
  if (topic.source !== 'linuxdo' || !topic.isSummaryPlaceholder) return { kind: 'public', topic } as const;
  if (detail?.isPrivateMessage === false && !detail.isSummaryPlaceholder && !isTopicAccessNotice(detail))
    return { kind: 'public', topic: detail } as const;
  return { kind: 'unresolved' } as const;
}

type Registration =
  | { phase: 'open' }
  | { phase: 'reading'; signal: AbortSignal; cached: boolean }
  | { phase: 'settled'; cached: boolean };

export function createTopicEntryVisit(key: string, initiallyCached: boolean) {
  let registration: Registration = { phase: 'open' };
  return {
    key,
    get settled() {
      return registration.phase === 'settled';
    },
    get cached() {
      return initiallyCached || (registration.phase !== 'open' && registration.cached);
    },
    claimVisit(signal: AbortSignal, via: 'detail' | 'cached') {
      if (
        signal.aborted ||
        registration.phase === 'settled' ||
        (registration.phase === 'reading' && !registration.signal.aborted)
      )
        return false;
      registration = { phase: 'reading', signal, cached: via === 'cached' };
      return true;
    },
    settleRequest(signal: AbortSignal) {
      if (registration.phase === 'reading' && signal === registration.signal && !signal.aborted)
        registration = { phase: 'settled', cached: registration.cached };
    }
  };
}

export type TopicEntryVisit = ReturnType<typeof createTopicEntryVisit>;
