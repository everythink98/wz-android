import type {
  RepliesResponse,
  Reply,
  ReplyOrder,
  ReplyWindowPosition,
  Source,
  TopicDetail
} from '@/domain/forum/models';
import { createUniquePageProjection, replyKey } from '@/domain/forum/feed';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { samePageParam } from '@/platform/query/useFirstPageInfiniteQuery';

export const REPLY_PAGE_SIZE = 30;
export type ReplyPageParam = ReplyWindowPosition;
export type ReplyCursorPosition = Extract<ReplyWindowPosition, { kind: 'cursor' }>;
export type ReplyWindowEdge = 'start' | 'end';
export type ReplyCommentIdRefreshTarget = { kind: 'comment-id'; commentId: number };
export type ReplyRefreshTarget = ReplyCommentIdRefreshTarget | { kind: 'delete-path'; deletePath: string };
export type ReplyDeletion = { target: ReplyRefreshTarget; countAtSend: number | undefined };
export type ReplyPage = RepliesResponse & {
  currentPage: number;
  currentOffset: number | null;
  // A bounded request can end before the server page does.
  position: ReplyPageParam;
};
export type RefreshAnchor = Pick<Reply, 'commentId' | 'floor'> & {
  rowKey?: string;
  revision?: string;
  offset: number;
  lastVisible?: Pick<Reply, 'commentId' | 'floor'>;
};
export type ReplyWindow = { pages: ReplyPage[] };
export type ReplyPageChange = ((replies: Reply[]) => Reply[]) | ReplyDeletion;

function samePost(a: Reply | TopicDetail, b: Reply | TopicDetail) {
  return (
    a.commentId === b.commentId &&
    a.author === b.author &&
    a.contentHtml === b.contentHtml &&
    a.likeCount === b.likeCount &&
    a.upvoteCount === b.upvoteCount &&
    a.dislikeCount === b.dislikeCount &&
    samePageParam(a.reactionSummary, b.reactionSummary) &&
    samePageParam(a.polls, b.polls)
  );
}

export function refreshMessage(
  previous: ReplyPage[],
  pages: ReplyPage[],
  detail: TopicDetail,
  refreshed?: TopicDetail
) {
  if (pages.some((page) => page.completeness === 'partial' || page.preview || page.nodeSeekPendingPollIds?.length))
    return '部分评论未更新，请重试';
  const updated = refreshed ? '主题已更新' : '评论已更新';
  if (refreshed && (detail.title !== refreshed.title || !samePost(detail, refreshed))) return updated;
  let comparable = true;
  for (const page of pages) {
    const before = previous.find(
      (old) => old.currentPage === page.currentPage && (old.currentOffset ?? 0) === (page.currentOffset ?? 0)
    );
    const count = before?.totalCount ?? detail.replyCount;
    if (count != null && page.totalCount != null && count !== page.totalCount) return updated;
    if (!before || before.completeness === 'partial' || before.preview) {
      comparable = false;
      continue;
    }
    if (
      before.hasMore !== page.hasMore ||
      before.items.length !== page.items.length ||
      before.items.some((old, i) => {
        const row = page.items[i];
        return old.floor !== row.floor || old.thanksCount !== row.thanksCount || !samePost(old, row);
      })
    )
      return updated;
  }
  return comparable ? '已是最新' : '已刷新';
}

export function matchesReplyRefreshTarget(row: Reply, target: ReplyRefreshTarget) {
  return target.kind === 'comment-id' ? row.commentId === target.commentId : row.deletePath === target.deletePath;
}

export function removeRepliesForRefresh(rows: Reply[], target: ReplyRefreshTarget) {
  const kept = rows.filter((row) => !matchesReplyRefreshTarget(row, target));
  return kept.length === rows.length ? rows : kept;
}

// Only a complete, counted collection can prove the row was already absent.
// In a slice, an unchanged total can still include a deletion outside that slice.
function afterDeletion(count: number | undefined, atSend: number | undefined, found: boolean, allRows: boolean) {
  if (count === undefined || (!found && (allRows || count !== atSend))) return count;
  return Math.max(0, count - 1);
}

export function removeReplyFromPage(page: ReplyPage, { target, countAtSend }: ReplyDeletion) {
  if (target.kind === 'comment-id' && page.excludedCommentIds?.includes(target.commentId)) return page;
  const items = removeRepliesForRefresh(page.items, target);
  const totalCount = afterDeletion(
    page.totalCount,
    countAtSend,
    items !== page.items,
    pageHasAllReplies(page) && page.totalCount === page.items.length
  );
  return items === page.items && totalCount === page.totalCount ? page : { ...page, items, totalCount };
}

export function removeReplyFromDetail(
  detail: TopicDetail,
  { target, countAtSend }: ReplyDeletion,
  newerPages?: ReplyPage[]
) {
  const replies = removeRepliesForRefresh(detail.replies, target);
  const count = detail.replyCount;
  // An adjacent read can publish its total without replacing the opening rows.
  // Use only rows associated with that total, never the superseded opening.
  const current = newerPages?.filter((page) => page.totalCount === count);
  const found = current?.length
    ? current.some((page) => page.items.some((row) => matchesReplyRefreshTarget(row, target)))
    : replies !== detail.replies && (detail.replyHasMore || count === detail.replies.length);
  const complete = current?.length
    ? current.some(pageHasAllReplies)
    : topicHasCompleteReplies(detail) && count === detail.replies.length;
  const replyCount = afterDeletion(count, countAtSend, !!found, complete);
  if (detail.source === 'linuxdo' && target.kind === 'comment-id') {
    const ids = detail.pendingReplyDeletions ?? [];
    if (ids.includes(target.commentId)) return detail;
    return { ...detail, replies, replyCount, pendingReplyDeletions: [...ids, target.commentId] };
  }
  return replies === detail.replies && replyCount === detail.replyCount ? detail : { ...detail, replies, replyCount };
}

export function mapReplyPages(pages: ReplyPage[], update: ReplyPageChange) {
  const mapped = pages.map((page) => {
    if (typeof update !== 'function') return removeReplyFromPage(page, update);
    const items = update(page.items);
    return items === page.items ? page : { ...page, items };
  });
  return mapped.some((page, i) => page !== pages[i]) ? mapped : pages;
}

export function pageHasAllReplies(page: ReplyPage) {
  return page.completeness === 'complete' && !page.hasMore && page.previousPage == null && !page.preview;
}
export function topicHasCompleteReplies(detail: TopicDetail) {
  return (
    detail.replyCompleteness === 'complete' &&
    !detail.replyHasMore &&
    !detail.replyPreview &&
    (detail.replies.length > 0 || detail.replyCount === 0)
  );
}

export function firstReplyData(detail: TopicDetail, order: ReplyOrder): ReplyWindow | undefined {
  const { replies, replyCount, replyCompleteness, replyPreview, replyNextOffset, replyNextPage, replyHasMore, source } =
    detail;
  if (!topicHasCompleteReplies(detail) && (order === 'newest' || !replies.length)) return;
  const stream = source === 'linuxdo';
  const offset = stream ? (replyNextOffset ?? undefined) : undefined;
  const page: ReplyPage = {
    position: { kind: 'start' },
    items: order === 'oldest' ? replies : replies.slice().reverse(),
    completeness: replyCompleteness,
    preview: replyPreview,
    nodeSeekPendingPollIds: detail.nodeSeekReplyPollIds,
    currentPage: 1,
    // The first Discourse interval always starts at stream offset zero, even at EOF.
    currentOffset: stream || replyNextOffset != null ? 0 : null,
    hasMore: !!replyHasMore,
    nextPage: offset != null && replyHasMore ? Math.floor(offset / REPLY_PAGE_SIZE) + 1 : (replyNextPage ?? null),
    nextOffset: replyNextOffset ?? null,
    totalCount: replyCount,
    ...(!replyPreview && offset != null && { streamEndOffset: offset })
  };
  return { pages: [page] };
}

export function reverseCompleteWindow(window: ReplyWindow): ReplyWindow | undefined {
  const [page] = window.pages;
  if (window.pages.length !== 1 || !pageHasAllReplies(page)) return;
  return { pages: [{ ...page, position: { kind: 'start' }, items: page.items.slice().reverse() }] };
}

export function replyCursor(page: number, offset: number | null, endOffset?: number): ReplyCursorPosition {
  return {
    kind: 'cursor',
    page,
    offset,
    ...(endOffset !== undefined && { endOffset })
  };
}
type ReplyRequest = Pick<ReplyPage, 'currentPage' | 'currentOffset' | 'streamEndOffset' | 'preview'>;
export function completeWindowCursor(page: ReplyRequest): ReplyCursorPosition {
  const position = replyCursor(page.currentPage, page.currentOffset, page.streamEndOffset);
  return { ...position, requireComplete: true };
}
function sameWindow(request: ReplyRequest, cursor: ReplyCursorPosition) {
  return request.currentPage === cursor.page && request.currentOffset === cursor.offset;
}

function adjacent(
  current: ReplyRequest,
  loaded: readonly ReplyRequest[],
  page: number | null | undefined,
  edge: ReplyWindowEdge,
  offset: number | null | undefined
) {
  const start = current.currentOffset;
  // Embedded preview rows can straddle a gap. Replace them from the beginning of their interval.
  if (current.preview?.edge === edge)
    return { ...replyCursor(current.currentPage, start), requireComplete: true } as const;
  if (page == null || page < 1) return;
  const bounded = current.streamEndOffset != null && start != null && offset != null && offset < start;
  const cursor = replyCursor(page, offset ?? null, bounded ? start : undefined);
  if (
    offset != null &&
    loaded.some((p) => p.preview?.edge === edge && p.preview.beyond?.some((extra) => extra.offset >= offset))
  )
    cursor.requireComplete = true;
  if (!sameWindow(current, cursor) && !loaded.some((p) => sameWindow(p, cursor))) return cursor;
}
export function nextReplyPage(
  last: ReplyRequest & Pick<ReplyPage, 'hasMore' | 'nextPage' | 'nextOffset'>,
  loaded: readonly ReplyRequest[] = []
) {
  return last.hasMore ? adjacent(last, loaded, last.nextPage, 'end', last.nextOffset) : undefined;
}
export function previousReplyPage(
  first: ReplyRequest & Pick<ReplyPage, 'previousPage' | 'previousOffset'>,
  loaded: readonly ReplyRequest[] = []
) {
  return adjacent(first, loaded, first.previousPage, 'start', first.previousOffset);
}
export function pageCursor(edge: ReplyWindowEdge, data: ReplyWindow | undefined) {
  const rows = data?.pages;
  if (!rows?.length) return;
  return edge === 'start' ? previousReplyPage(rows[0], rows) : nextReplyPage(rows[rows.length - 1], rows);
}

// A refresh outside the opening has spent its one extra read on the anchor.
// Keep just the already-read interval needed to display the rest of the viewport.
export function refreshedTargetWindow(
  live: ReplyWindow | undefined,
  page: ReplyPage,
  anchor: RefreshAnchor
): ReplyWindow | undefined {
  const { position } = page;
  if (position.kind !== 'cursor') return;
  const window: ReplyWindow = { pages: [page] };
  const tail = anchor.lastVisible;
  const first = findReplyLocation(page.items, anchor);
  if (!tail || !first) return window;
  const last = findReplyLocation(page.items, tail);
  if (last) {
    if (page.items.indexOf(last) <= page.items.indexOf(first)) return;
    if ((last.pinned || last.hot) && !findReplyLocation(cachedReplyPageAt(live, position)?.items ?? [], tail)) return;
    return window;
  }
  if (!live || page.preview || page.completeness === 'partial' || !sameWindow(page, position)) return;
  const start = live.pages.findIndex((old) => sameWindow(old, position) && findReplyLocation(old.items, anchor));
  if (start < 0) return;
  const previous = live.pages[start];
  // Equal cursors can still mask a shifted interval. Pinned copies don't
  // establish where the ordered replies end.
  const lastReply = (rows: Reply[]) => rows.filter((row) => !row.pinned && !row.hot).at(-1);
  const before = lastReply(previous.items);
  const after = lastReply(page.items);
  if (
    previous.preview ||
    previous.streamEndOffset !== page.streamEndOffset ||
    !before ||
    !after ||
    replyKey(before) !== replyKey(after)
  )
    return;
  for (let i = start + 1; i < live.pages.length; i++) {
    const next = pageCursor('end', window);
    const candidate = live.pages[i];
    if (!next || candidate.preview || candidate.completeness === 'partial' || !sameWindow(candidate, next)) return;
    if (next.endOffset != null && candidate.streamEndOffset !== next.endOffset) return;
    window.pages.push({ ...candidate, position: next });
    if (findReplyLocation(candidate.items, tail)) return window;
  }
}

export function needsPartialReplyRead(source: Source, page: ReplyPage) {
  return (
    !!page.nodeSeekPendingPollIds?.length || (source === 'linuxdo' && !page.preview && page.completeness === 'partial')
  );
}
function cachedReplyPageAt(data: ReplyWindow | undefined, position: ReplyPageParam) {
  return data?.pages.find((page) =>
    position.kind === 'cursor' ? sameWindow(page, position) : samePageParam(page.position, position)
  );
}
export function replaceReplyPage(
  cached: ReplyWindow | undefined,
  position: ReplyPageParam,
  page: ReplyPage,
  deleted = false
): ReplyWindow {
  const prior = cachedReplyPageAt(cached, position);
  // A start or target can resolve to a different page after a write. Its old
  // neighbours would leave a gap that neither end cursor can reach.
  if (!cached || !prior || prior.currentPage !== page.currentPage || prior.currentOffset !== page.currentOffset)
    return { pages: [{ ...page, position }] };
  // Deletion shifts higher offsets or page numbers in the site's own index.
  // Yaohuo numbers pages newest first, regardless of the chosen display order.
  const pages = cached.pages.flatMap((old) => {
    if (old === prior) return { ...page, position: deleted ? position : old.position };
    return !deleted || (old.currentOffset ?? old.currentPage) < (page.currentOffset ?? page.currentPage) ? old : [];
  });
  return { pages };
}

function visibleReplyPages(data: ReplyWindow | undefined): { pages: ReplyPage[]; previewGap?: ReplyWindowEdge } {
  const pages = data?.pages ?? [];
  if (!pages.some((page) => page.preview)) return { pages };
  let previewGap: ReplyWindowEdge | undefined;
  // A preview only fills intervals for which we have no confirmed results yet.
  const visible = pages.filter((page) => !page.preview);
  for (const page of pages) {
    const preview = page.preview;
    if (!preview) continue;
    const prefix = preview.edge === 'start';
    const index = pages.indexOf(page);
    const replacement = pages[index + (prefix ? -1 : 1)];
    if (!replacement || replacement.currentOffset !== page.currentOffset) return { pages };
    const extras = preview.beyond?.filter(
      ({ offset }) =>
        !visible.some(
          (p) =>
            p.completeness === 'complete' &&
            p.currentOffset != null &&
            p.currentOffset <= offset &&
            p.streamEndOffset != null &&
            p.streamEndOffset > offset
        )
    );
    if (extras?.length) {
      // These rows sit beyond the confirmed edge. Retry advances that edge;
      // rereading already complete pages can never close this gap.
      previewGap = preview.edge;
      const items = page.items.filter((row) => extras.some((extra) => extra.commentId === row.commentId));
      const index = prefix ? 0 : visible.length - 1;
      const edge = visible[index];
      visible[index] = {
        ...edge,
        items: prefix ? [...items, ...edge.items] : [...edge.items, ...items]
      };
    }
  }
  return { pages: visible, previewGap };
}
export function createReplyPageProjection() {
  const project = createUniquePageProjection(replyKey);
  return (data: ReplyWindow | undefined) => {
    const { pages, previewGap } = visibleReplyPages(data);
    return {
      items: project(pages.map((page) => page.items)),
      previewGap,
      partial: !!previewGap || pages.some((p) => p.completeness === 'partial')
    };
  };
}
export function mergedReplyPages(data: ReplyWindow | undefined) {
  return createReplyPageProjection()(data).items;
}
