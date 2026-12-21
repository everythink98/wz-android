import type { QueryClient } from '@tanstack/react-query';
import { authenticatedReadAt, sameReadAccess } from '@/domain/forum/readPlan';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { forumQueryKeys } from '@/platform/query/serverState';
import { invalidateTopicLists, refreshTopicOpening } from '@/platform/query/topicViews';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';

export function refreshEditedTopic(
  queryClient: QueryClient,
  runtime: () => TopicComposerRouteRuntimeValue,
  ticket: WritableSessionTicket,
  topicId: string
) {
  const { source, sessionEpoch } = ticket;
  const owner = runtime();
  if (!owner.isWritableSessionTicketCurrent(ticket)) return;
  const plan = owner.getReadPlan(source, 'topic');
  if (!authenticatedReadAt(plan, sessionEpoch)) return;
  invalidateTopicLists(queryClient, source, 'saved', sessionEpoch);
  const isCurrent = () => {
    const current = runtime();
    return current.isWritableSessionTicketCurrent(ticket) && sameReadAccess(plan, current.getReadPlan(source, 'topic'));
  };
  const detailKey = forumQueryKeys.topic(plan, topicId);
  void refreshTopicOpening(queryClient, detailKey, isCurrent, (topic, signal) =>
    runtime().getTopic({ source, id: topicId, topic, trackVisit: false, signal }, { plan })
  ).catch(() => runtime().notify('修改已保存，正文刷新失败，可在主题菜单刷新全文'));
}
