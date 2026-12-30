import type { QueryClient } from '@tanstack/react-query';
import { authenticatedReadAt, sameReadAccess } from '@/domain/forum/readPlan';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { forumQueryKeys } from '@/platform/query/serverState';
import { invalidateTopicLists, refreshTopicOpening } from '@/forum/topicViews';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';

export function refreshEditedTopic(
  queryClient: QueryClient,
  runtime: () => Pick<
    TopicComposerRouteRuntimeValue,
    'getReadPlan' | 'isWritableSessionTicketCurrent' | 'getTopic' | 'notify'
  >,
  ticket: WritableSessionTicket,
  topicId: string,
  status: 'saved' | 'partial'
) {
  const { source, sessionEpoch } = ticket;
  const plan = runtime().getReadPlan(source, 'topic');
  const canRead = authenticatedReadAt(plan, sessionEpoch);
  if (status === 'saved' || canRead) invalidateTopicLists(queryClient, ticket, 'saved');
  if (!canRead) return;
  const isCurrent = () => {
    const current = runtime();
    return current.isWritableSessionTicketCurrent(ticket) && sameReadAccess(plan, current.getReadPlan(source, 'topic'));
  };
  const detailKey = forumQueryKeys.topic(plan, topicId);
  void refreshTopicOpening(queryClient, detailKey, isCurrent, (topic, signal) =>
    runtime().getTopic({ source, id: topicId, topic, trackVisit: false, signal }, { plan })
  ).catch(() => {
    if (isCurrent()) runtime().notify('正文刷新失败，可在主题菜单刷新全文');
  });
}
