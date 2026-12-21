import { mapChanged } from '@/domain/forum/mapChanged';
import type { InfiniteData } from '@tanstack/react-query';
import type {
  RepliesResponse,
  Reply,
  ReplyOrder,
  ReplyWindowPosition,
  Source,
  TopicDetail
} from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { replyKey, createUniquePageProjection } from '@/domain/forum/feed';

export const REPLY_PAGE_SIZE = 30;

export type ReplyPageParam = ReplyWindowPosition;
export type ReplyCursorPosition = Extract<ReplyWindowPosition, { kind: 'cursor' }>;
export type ReplyWindowEdge = 'start' | 'end';
export type ReplyCommentIdRefreshTarget = { kind: 'comment-id'; commentId: number };
export type ReplyRefreshTarget = ReplyCommentIdRefreshTarget | { kind: 'delete-path'; deletePath: string };
export type ReplyDeletion = { target: ReplyRefreshTarget; countAtSend: number | undefined };
export type ReplyPage = RepliesResponse & {
  requestedOffset: number | null;
  requestedPage: number;
};

export function matchesReplyRefreshTarget(reply: Reply, target: ReplyRefreshTarget) {
  return target.kind === 'comment-id' ? reply.commentId === target.commentId : reply.deletePath === target.deletePath;
}

export function removeRepliesForRefresh(replies: Reply[], target: ReplyRefreshTarget) {
  const keep = replies.filter((reply) => !matchesReplyRefreshTarget(reply, target));
  return keep.length === replies.length ? replies : keep;
}

function countAfterDeletion(count: number | undefined, remaining: number) {
  return count !== undefined && Number.isSafeInteger(count) && count > remaining ? count - 1 : count;
}

// A matching row proves presence. Only a complete set proves absence. If a
// partial read echoes the pre-write total it cannot replace a confirmed count.
export function removeReplyFromDetail(
  detail: TopicDetail,
  { target, countAtSend }: ReplyDeletion,
  { pages, confirmedCount }: { pages?: ReplyPage[]; confirmedCount?: number }
) {
  const replies = removeRepliesForRefresh(detail.replies, target);
  const current = pages?.filter((page) => page.totalCount !== undefined && page.totalCount === detail.replyCount);
  const present = current?.length
    ? current.some((page) => page.items.some((item) => matchesReplyRefreshTarget(item, target)))
    : replies !== detail.replies;
  const complete = current?.length ? current.some(pageHasAllReplies) : topicHasCompleteReplies(detail);
  let replyCount = detail.replyCount;
  if (present) replyCount = countAfterDeletion(replyCount, current?.length ? 0 : replies.length);
  else if (!complete && replyCount === countAtSend) replyCount = confirmedCount ?? countAfterDeletion(countAtSend, 0);
  return replies === detail.replies && replyCount === detail.replyCount ? detail : { ...detail, replies, replyCount };
}

export function removeReplyFromPage(page: ReplyPage, { target, countAtSend }: ReplyDeletion) {
  const items = removeRepliesForRefresh(page.items, target);
  let totalCount = page.totalCount;
  if (items !== page.items) totalCount = countAfterDeletion(totalCount, items.length);
  else if (totalCount === countAtSend && !pageHasAllReplies(page)) totalCount = undefined;
  return items === page.items && totalCount === page.totalCount ? page : { ...page, items, totalCount };
}

export type ReplyPageChange = ((replies: Reply[]) => Reply[]) | ReplyDeletion;

export function mapReplyPages(pages: ReplyPage[], update: ReplyPageChange) {
  return mapChanged(pages, (page) => {
    if (typeof update !== 'function') return removeReplyFromPage(page, update);
    const items = update(page.items);
    return items === page.items ? page : { ...page, items };
  });
}

export function pageHasAllReplies(page: ReplyPage) {
  return (
    page.completeness === 'complete' &&
    !page.preview &&
    !page.hasMore &&
    page.previousPage == null &&
    page.previousOffset == null &&
    page.currentPage === 1 &&
    (page.currentOffset ?? 0) === 0 &&
    page.items.length === page.totalCount
  );
}

export function topicHasCompleteReplies(detail: TopicDetail) {
  return (
    detail.replyCompleteness === 'complete' &&
    typeof detail.replyCount === 'number' &&
    detail.replyHasMore === false &&
    detail.replies.length === detail.replyCount
  );
}

function hasPartialOpening(detail: TopicDetail) {
  return isDiscourseSource(detail.source) && detail.replyCompleteness === 'partial';
}

function topicReplyPage(detail: TopicDetail, order: ReplyOrder): ReplyPage {
  const completeNewest = order === 'newest' && topicHasCompleteReplies(detail);
  const preview = hasPartialOpening(detail) && detail.replyHasMore;
  const nextOffset = completeNewest ? null : (detail.replyNextOffset ?? null);
  return {
    ...(preview ? { preview: detail.replyPreview ?? { edge: 'end' as const } } : {}),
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

export function visibleReplyPages(data: InfiniteData<ReplyPage, ReplyPageParam> | undefined) {
  const pages = data?.pages ?? [];
  if (pages.length < 2) return pages;
  const index = pages.findIndex((page) => page.preview);
  if (index < 0) return pages;
  const original = pages[index];
  const { edge, beyond } = original.preview!;
  const replacement = pages[edge === 'end' ? index + 1 : index - 1];
  if (replacement?.completeness !== 'complete' || replacement.requestedOffset !== original.requestedOffset)
    return pages;
  const visible = pages.filter((_, i) => i !== index);
  // A targeted jump can expose rows past the first replacement page. Keep
  // those rows at the open edge until their own slots have been covered.
  if (!beyond?.length) return visible;
  const boundary = edge === 'end' ? visible.length - 1 : 0;
  const last = visible[boundary];
  const pendingOffset = edge === 'end' ? last.nextOffset : last.previousOffset;
  if (pendingOffset == null) return visible;
  const pending = new Set(beyond.filter(({ offset }) => offset >= pendingOffset).map(({ commentId }) => commentId));
  const extra = original.items.filter(({ commentId }) => commentId && pending.has(commentId));
  if (extra.length)
    visible[boundary] = {
      ...last,
      completeness: 'partial',
      items: edge === 'end' ? [...last.items, ...extra] : [...extra, ...last.items]
    };
  return visible;
}

export function createReplyPageProjection() {
  const project = createUniquePageProjection<Reply>((reply) => reply.commentId ?? replyKey(reply));
  return (data: InfiniteData<ReplyPage, ReplyPageParam> | undefined) =>
    project(visibleReplyPages(data).map((page) => page.items));
}

export function mergedReplyPages(data: InfiniteData<ReplyPage, ReplyPageParam> | undefined) {
  return createReplyPageProjection()(data);
}

// A normal indexed read may expose a subset and still advance to its next page.
// The unresolved interval can be retried without discarding subsequent pages.
export function needsPartialReplyRead(source: Source, page: ReplyPage) {
  if (source === 'nodeseek') return Boolean(page.nodeSeekPendingPollIds?.length);
  return isDiscourseSource(source) && !page.preview && page.completeness === 'partial' && page.requestedOffset !== null;
}

type ReplyRequest = Pick<ReplyPage, 'requestedPage' | 'requestedOffset' | 'streamEndOffset' | 'preview'>;

// The first missing slot can precede visible rows. Re-read the whole indexed
// interval so a complete response replaces the preview in either direction.
export function completeWindowCursor(page: ReplyRequest): ReplyCursorPosition {
  return {
    ...replyCursor(page.requestedPage, page.requestedOffset, page.preview ? undefined : page.streamEndOffset),
    requireComplete: true
  };
}

function unvisitedCursor(
  current: ReplyRequest,
  loaded: readonly ReplyRequest[] | undefined,
  page: number,
  offset: number | null = null
): ReplyCursorPosition | undefined {
  if (current.requestedPage === page && (current.requestedOffset ?? null) === offset) return;
  if (loaded?.some((item) => item.requestedPage === page && item.requestedOffset === offset)) return;
  // The preceding chronological interval stops exactly at this window. In
  // either list order its start may have been clamped to zero near the opening.
  if (
    current.streamEndOffset !== undefined &&
    offset !== null &&
    current.requestedOffset !== null &&
    offset < current.requestedOffset
  )
    return replyCursor(page, offset, current.requestedOffset);
  // Any page replacing already displayed anchor slots needs the same complete
  // receipt as the initial preview. A missing ID is not proof of deletion.
  if (
    offset !== null &&
    loaded?.some(({ preview }) =>
      preview?.beyond?.some((slot) => slot.offset >= offset && slot.offset < offset + REPLY_PAGE_SIZE)
    )
  )
    return { ...replyCursor(page, offset), requireComplete: true };
  return replyCursor(page, offset);
}

export function nextReplyPage(
  last: ReplyRequest & Pick<ReplyPage, 'hasMore' | 'nextPage' | 'nextOffset'>,
  loaded?: readonly ReplyRequest[]
) {
  if (last.preview?.edge === 'end') return completeWindowCursor(last);
  if (!last.hasMore || !last.nextPage) return;
  return unvisitedCursor(last, loaded, last.nextPage, last.nextOffset);
}

export function previousReplyPage(
  first: ReplyRequest & Pick<ReplyPage, 'previousPage' | 'previousOffset'>,
  loaded?: readonly ReplyRequest[]
) {
  if (first.preview?.edge === 'start') return completeWindowCursor(first);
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

export type ReplyWindow = InfiniteData<ReplyPage, ReplyPageParam>;

export function matchesReplyCursor(position: ReplyWindowPosition | undefined, cursor: ReplyCursorPosition) {
  return (
    position?.kind === 'cursor' &&
    position.page === cursor.page &&
    position.offset === cursor.offset &&
    position.endOffset === cursor.endOffset
  );
}

export function replyCursor(page: number, offset: number | null, endOffset?: number): ReplyCursorPosition {
  return { kind: 'cursor', page, offset, ...(endOffset === undefined ? {} : { endOffset }) };
}

export function replaceReplyPage(
  cached: ReplyWindow | undefined,
  position: ReplyPageParam,
  page: ReplyPage
): ReplyWindow {
  const param = replyCursor(
    page.requestedPage,
    page.requestedOffset,
    position.kind === 'cursor' ? position.endOffset : undefined
  );
  if (!cached || position.kind !== 'cursor') return { pages: [page], pageParams: [param] };
  const index = cached.pages.findIndex(
    (item) => item.currentPage === position.page && (item.currentOffset ?? null) === position.offset
  );
  const pages = cached.pages.slice();
  const pageParams = cached.pageParams.slice();
  const slot = index < 0 ? pages.length : index;
  pages[slot] = page;
  pageParams[slot] = param;
  return { pages, pageParams };
}

// Retain a gap only in a known window. Authentication and cancellation invalidate the whole read.
export function settleReplyPages(
  results: PromiseSettledResult<ReplyPage>[],
  previous: ReplyWindow | undefined,
  isLocalFailure: (reason: unknown) => boolean
) {
  let failure: PromiseRejectedResult | undefined;
  const pages = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    if (!previous?.pages[index] || !isLocalFailure(result.reason)) throw result.reason;
    failure ??= result;
    return previous.pages[index];
  });
  return { pages, failure };
}
