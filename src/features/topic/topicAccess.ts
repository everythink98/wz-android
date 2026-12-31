import type { Topic, TopicLocationTarget } from '@/domain/forum/models';
import type { ReaderCommand, ReaderView } from '@/domain/reader/readerRecordState';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { TopicEntryPrefetch } from './model/topicEntryQuery';
import type { TopicSessionController } from './useTopicSessionController';
import type { ReadRecovery, RequestReadVerification } from '@/forum/readRecovery';
import type { TopicReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown, sourceReadAction } from '@/sources/sourceErrors';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { topicKey } from '@/domain/forum/entityKeys';

export interface TopicAccess {
  focused: boolean;
  isSoleTopicRoute: () => boolean;
  appActive: boolean;
  commitReaderData: (command: ReaderCommand) => void;
  linuxDoIdentityKey?: string;
  notify: (message: string) => void;
  onRetryIdentityStatus: (source: SessionSource) => Promise<unknown> | unknown;
  onOpenTopic: (topic: Topic) => void;
  onReplyLocationResolved: (location: TopicLocationTarget) => void;
  readerData: Pick<ReaderView, 'favorites'>;
  requestReadVerification: RequestReadVerification;
  showYaohuoLogin: (message?: string) => void;
  readGateway: TopicReadGateway;
  location?: TopicLocationTarget;
  locationRequestId?: number;
  topicSession: TopicSessionController;
  entryPrefetch?: TopicEntryPrefetch;
  routeKey?: string;
}

export function useTopicAccess(input: TopicAccess) {
  const {
    readGateway,
    focused,
    topicSession: {
      state: { selectedTopic: topic }
    }
  } = input;
  const { source } = topic;
  const access = readGateway.getReadPlans(source, 'topic', 'replies', 'reply');
  const key = topicKey(topic);
  const scope = JSON.stringify([
    key,
    access.topic.sessionEpoch,
    input.routeKey,
    topic.isPrivateMessage,
    topic.privateMessageScope,
    source === 'linuxdo' && input.linuxDoIdentityKey
  ]);
  const visit = useScopedVisit(focused ? scope : null);
  const owns = () =>
    visit.isCurrent() && readGateway.getReadPlan(source, 'topic').sessionEpoch === access.topic.sessionEpoch;
  function permits(plan: ForumReadPlan) {
    return owns() && sameReadAccess(plan, readGateway.getReadPlan(plan.source, plan.operation));
  }
  async function verify(site: SessionSource, message: string, recovery: ReadRecovery) {
    try {
      if (await input.requestReadVerification(site, message, recovery)) return;
    } catch {
      // A failed handoff cannot resume a pending jump.
    }
    recovery.cancel?.();
  }
  function failure(reason: unknown, recovery: ReadRecovery, silent = false) {
    const info = sourceErrorFromUnknown(source, reason);
    const action = sourceReadAction(source, info);
    if (action?.type === 'login') return;
    if (action?.type === 'verify') void verify(action.source, action.message, recovery);
    else if (!silent) input.notify(info.message);
  }
  return { input, topic, key, scope, access, owns, permits, failure, verify };
}
export type Visit = ReturnType<typeof useTopicAccess>;
