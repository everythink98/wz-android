import type { InfiniteData } from '@tanstack/react-query';
import type { RepliesResponse, Reply, ReplyOrder, ReplyWindowPosition, TopicDetail } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { replyKey, createUniquePageProjection } from '@/domain/forum/feed';

export const REPLY_PAGE_SIZE = 30;

export type ReplyPageParam = ReplyWindowPosition;
export type ReplyCursorPosition = Extract<ReplyWindowPosition, { kind: 'cursor' }>;
export type ReplyWindowEdge = 'start' | 'end';
export type ReplyPage = RepliesResponse & { requestedOffset: number | null; requestedPage: number };

export function topicHasCompleteReplies(detail: TopicDetail) {
  return (
    detail.replyCompleteness === 'complete' &&
    typeof detail.replyCount === 'number' &&
    detail.replyHasMore === false &&
    detail.replies.length === detail.replyCount
  );
}

function topicReplyPage(detail: TopicDetail, order: ReplyOrder): ReplyPage {
  const completeNewest = order === 'newest' && topicHasCompleteReplies(detail);
  const nextOffset = completeNewest ? null : (detail.replyNextOffset ?? null);
  return {
    items: completeNewest ? [...detail.replies].reverse() : detail.replies,
    ...(detail.nodeSeekReplyPollIds?.length ? { nodeSeekPendingPollIds: detail.nodeSeekReplyPollIds } : {}),
    completeness: detail.replyCompleteness ?? 'partial',
    currentPage: 1,
    currentOffset: 0,
    previousPage: null,
    previousOffset: null,
    hasMore: completeNewest ? false : Boolean(detail.replyHasMore),
    nextPage: isDiscourseSource(detail.source)
      ? nextOffset === null
        ? null
        : Math.floor(nextOffset / REPLY_PAGE_SIZE) + 1
      : (detail.replyNextPage ?? null),
    nextOffset,
    totalCount: detail.replyCount,
    replyWatermark: detail.replyWatermark,
    requestedPage: 1,
    requestedOffset: 0
  };
}

export function firstReplyData(
  detail: TopicDetail,
  order: ReplyOrder
): InfiniteData<ReplyPage, ReplyPageParam> | undefined {
  if (detail.replyCompleteness !== 'complete' && detail.replies.length === 0) return undefined;
  if (order === 'newest' && !topicHasCompleteReplies(detail)) return undefined;
  return { pages: [topicReplyPage(detail, order)], pageParams: [{ kind: 'start' }] };
}

export function cachedReplyPageAt(data: InfiniteData<ReplyPage, ReplyPageParam> | undefined, position: ReplyPageParam) {
  if (position.kind === 'start') return data?.pageParams[0]?.kind === 'start' ? data.pages[0] : undefined;
  if (position.kind === 'cursor')
    return data?.pages.find(
      (page) =>
        page.currentPage === position.page && (position.offset === null || position.offset === page.currentOffset)
    );
  return undefined;
}

export function createReplyPageProjection() {
  const project = createUniquePageProjection<Reply>((reply) => reply.commentId ?? replyKey(reply));
  return (data: InfiniteData<ReplyPage, ReplyPageParam> | undefined) =>
    project(data?.pages.map((page) => page.items) ?? []);
}

export function mergedReplyPages(data: InfiniteData<ReplyPage, ReplyPageParam> | undefined) {
  return createReplyPageProjection()(data);
}

type ReplyRequest = Pick<ReplyPage, 'requestedPage' | 'requestedOffset'>;

function unvisitedCursor(
  current: ReplyRequest,
  loaded: readonly ReplyRequest[] | undefined,
  page: number,
  offset: number | null = null
): ReplyCursorPosition | undefined {
  if (current.requestedPage === page && (current.requestedOffset ?? null) === offset) return;
  if (loaded?.some((item) => item.requestedPage === page && item.requestedOffset === offset)) return;
  return { kind: 'cursor', page, offset };
}

export function nextReplyPage(
  last: ReplyRequest & Pick<ReplyPage, 'hasMore' | 'nextPage' | 'nextOffset'>,
  loaded?: readonly ReplyRequest[]
) {
  if (!last.hasMore || !last.nextPage) return;
  return unvisitedCursor(last, loaded, last.nextPage, last.nextOffset);
}

export function previousReplyPage(
  first: ReplyRequest & Pick<ReplyPage, 'previousPage' | 'previousOffset'>,
  loaded?: readonly ReplyRequest[]
) {
  if (!first.previousPage || first.previousPage <= 0) return;
  return unvisitedCursor(first, loaded, first.previousPage, first.previousOffset);
}

export function replyEdgePosition(
  data: { pages: ReplyPage[] } | undefined,
  edge: ReplyWindowEdge
): ReplyWindowPosition {
  const pages = data?.pages || [];
  if (!pages.length) return { kind: 'start' };
  const cursor = edge === 'start' ? previousReplyPage(pages[0], pages) : nextReplyPage(pages.at(-1)!, pages);
  return cursor || { kind: 'start' };
}
