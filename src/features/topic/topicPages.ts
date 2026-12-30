import { type QueryClient, type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { nodeSeekReplyFloorLimit } from '@/domain/forum/replyLocation';
import type { ReplyOrder, TopicDetail, Topic, ReplyWindowPosition } from '@/domain/forum/models';
import { type ReplyPage, REPLY_PAGE_SIZE, type ReplyWindow } from './model/replyPagination';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { captureDiscoursePolicyRead } from '@/forum/discoursePolicyCache';
import { forumQueryKeys } from '@/platform/query/serverState';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { Visit } from './topicAccess';

export function pageReader(client: QueryClient, visit: Visit) {
  const {
    access,
    input: { readGateway, linuxDoIdentityKey }
  } = visit;
  return async function read(
    detail: Topic,
    order: ReplyOrder,
    position: ReplyWindowPosition,
    signal: AbortSignal,
    trace?: DiagnosticTrace,
    pending?: ReplyPage,
    prefetch?: true
  ): Promise<ReplyPage> {
    const { source, id, categoryId, isPrivateMessage, privateMessageScope, replyCount } = detail;
    const project =
      linuxDoIdentityKey && source === 'linuxdo'
        ? captureDiscoursePolicyRead(
            client,
            { identityKey: linuxDoIdentityKey, sessionEpoch: access.replies.sessionEpoch },
            id
          )
        : undefined;
    const result = await readGateway.getReplies(
      {
        source,
        id,
        categoryId,
        isPrivateMessage,
        privateMessageScope,
        replyCount,
        pendingReplyDeletions: client.getQueryData<TopicDetail>(
          forumQueryKeys.topic(access.topic, id, visit.topic.isPrivateMessage)
        )?.pendingReplyDeletions,
        order,
        position,
        signal,
        limit: REPLY_PAGE_SIZE,
        ...(pending?.nodeSeekPendingPollIds && {
          nodeSeekTopicPage: { topicId: id, order, pollIds: pending.nodeSeekPendingPollIds, page: pending }
        })
      },
      { plan: access.replies, trace, ...(prefetch && { deferReadingObservation: true }) }
    );
    if (!result.currentPage || !Number.isSafeInteger(result.currentPage) || result.currentPage < 1)
      throw new Error('原站未确认回复窗口页码');
    if (!result.partialReplyIds && sourceDiagnosticSummary(result)?.isParseEmpty)
      throw new Error('评论解析为空，请重试');
    return {
      ...result,
      position: pending?.position ?? position,
      items: project ? result.items.map(project) : result.items,
      currentPage: result.currentPage,
      currentOffset: result.currentOffset ?? null
    };
  };
}

type FloorMenuWindow = { order: ReplyOrder; pages: ReplyPage[] };
type FloorMenuQuery = { queryKey: QueryKey; queryFn: QueryFunction<FloorMenuWindow> };

export function floorMenu(
  client: QueryClient,
  visit: Visit,
  detailKey: QueryKey,
  detail: TopicDetail | null,
  owner: string | undefined,
  read: ReturnType<typeof pageReader>
): FloorMenuQuery | undefined {
  if (
    !detail ||
    detail.source !== 'nodeseek' ||
    detail.accessRequirement ||
    visit.access.replies.state !== 'ready' ||
    !detail.replyHasMore ||
    nodeSeekReplyFloorLimit(detail) !== undefined
  )
    return;
  const { access, permits } = visit;
  const newest = forumQueryKeys.replies(detailKey, 'newest', access.replies.cacheScope, owner);
  return {
    queryKey: [...newest, 'floor-menu'],
    async queryFn({ signal }) {
      if (!permits(access.replies) || signal.aborted) throw new Error('楼层列表读取已取消');
      const cached = client.getQueryState<ReplyWindow>(newest);
      if (!cached?.isInvalidated && cached?.data?.pages[0].replyWatermark) {
        return { order: 'newest', pages: cached.data.pages };
      }
      const last = detail.nodeSeekLastPage;
      let order: ReplyOrder = last ? 'oldest' : 'newest';
      let result = last
        ? await read(detail, order, { kind: 'cursor', page: last, offset: null }, signal)
        : await read(detail, order, { kind: 'start' }, signal);
      if (order === 'oldest' && result.hasMore && permits(access.replies) && !signal.aborted) {
        order = 'newest';
        result = await read(detail, order, { kind: 'start' }, signal);
      }
      if (!permits(access.replies) || signal.aborted || !result.replyWatermark) throw new Error('原站未确认末楼');
      return { order, pages: [result] };
    }
  };
}

export function readMenuWindow(client: QueryClient, query: FloorMenuQuery | undefined, order: ReplyOrder) {
  if (!query) return;
  const state = client.getQueryState<FloorMenuWindow>(query.queryKey);
  return !state?.isInvalidated && state?.data?.order === order ? state.data.pages[0] : undefined;
}
