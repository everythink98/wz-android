import type { Reply, ReplyLocationTarget, ReplyOrder, TopicDetail, Source } from '@/domain/forum/models';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { createEditedReplyUpdater } from '@/sources/replyContent';
import {
  mapReplyPages,
  matchesReplyRefreshTarget,
  removeReplyFromPage,
  replyCursor,
  replaceReplyPage,
  type ReplyCursorPosition,
  type ReplyPage,
  type ReplyPageParam,
  type ReplyWindow
} from '../model/replyPagination';
import type { ReplyRefreshCommand } from '../model/types';
import { shouldApplyEditedReplyFallback } from './actionHelpers';

export type ReplyWrite = Exclude<ReplyRefreshCommand, { kind: 'manual' | 'partial' }>;

export function replyWriteCursor(
  command: ReplyWrite,
  current: ReplyWindow | undefined
): ReplyCursorPosition | undefined {
  if (command.kind === 'created') return replyCursor(1, null);
  const index =
    current?.pages.findIndex((page) => page.items.some((reply) => matchesReplyRefreshTarget(reply, command.target))) ??
    -1;
  const page = current?.pages[index];
  if (!command.position && !page) return;
  const existing = command.position ?? current?.pageParams[index];
  return replyCursor(
    command.position?.page || page?.currentPage || page?.requestedPage || 1,
    command.position?.offset ?? page?.currentOffset ?? page?.requestedOffset ?? null,
    existing?.kind === 'cursor' ? existing.endOffset : undefined
  );
}

export function replyWritePosition(
  command: ReplyWrite,
  cursor: ReplyCursorPosition,
  count: number | undefined
): ReplyCursorPosition | { kind: 'start' } {
  if (
    command.kind === 'created' ||
    (command.kind === 'deleted' &&
      (count === 0 || (count !== undefined && cursor.offset !== null && cursor.offset >= count)))
  )
    return { kind: 'start' };
  return cursor;
}

export function usesCreatedReplyTarget(command: ReplyWrite, source: Source) {
  return (
    command.kind === 'created' && Boolean(command.createdTarget || source === 'nodeseek' || isDiscourseSource(source))
  );
}

function replyLocationTarget(reply: Reply | undefined, pageHint?: number): ReplyLocationTarget | undefined {
  if (!reply?.commentId && !reply?.floor) return undefined;
  return {
    ...(reply.commentId ? { commentId: reply.commentId } : {}),
    ...(reply.floor ? { floor: reply.floor } : {}),
    ...(pageHint ? { pageHint } : {})
  };
}

export async function readAfterReplyWrite(
  command: ReplyWrite,
  refreshedDetail: TopicDetail,
  replyOrder: ReplyOrder,
  position: ReplyPageParam,
  signal: AbortSignal,
  trace: DiagnosticTrace,
  loadReplyPage: (
    detail: TopicDetail,
    order: ReplyOrder,
    position: ReplyPageParam,
    signal: AbortSignal,
    trace: DiagnosticTrace
  ) => Promise<ReplyPage>
): Promise<{ pages: [ReplyPage]; createdTarget?: ReplyLocationTarget }> {
  async function readPage(order: ReplyOrder, cursor: ReplyPageParam) {
    const page = await loadReplyPage(refreshedDetail, order, cursor, signal, trace);
    return command.kind === 'deleted' ? removeReplyFromPage(page, command) : page;
  }

  if (command.kind === 'created' && usesCreatedReplyTarget(command, refreshedDetail.source)) {
    const target = command.createdTarget;
    markDiagnosticStage(trace, 'apply', {
      state: 'refresh-unconfirmed',
      hasTarget: Boolean(target)
    });
    if (!target) throw new Error('回复已提交，但原站未返回可定位的评论');
    const page = await readPage(replyOrder, {
      kind: 'target',
      target: { floor: target.floor, ...(target.pageHint ? { pageHint: target.pageHint } : {}) }
    });
    const match = findReplyLocation(page.items, target);
    const matched = Boolean(match && match.floor === target.floor);
    markDiagnosticStage(trace, 'apply', {
      state: matched ? 'refresh-success' : 'refresh-unconfirmed',
      hasTarget: true,
      isTargetMatched: matched,
      itemCount: page.items.length
    });
    if (!matched) throw new Error('回复已提交，但回读未找到该评论');

    return { pages: [page], createdTarget: replyLocationTarget(match, page.currentPage) };
  }
  const known =
    typeof refreshedDetail.replyCount === 'number'
      ? refreshedDetail.replyCount > 0
      : refreshedDetail.source === 'nodeseek';
  if (position.kind === 'start' && replyOrder === 'oldest' && known) {
    const tail = await readPage('newest', { kind: 'start' });
    const createdTarget = replyLocationTarget(tail.items[0], tail.currentPage);
    if (!createdTarget) throw new Error('原站未返回可定位的最新回复');
    const page = await readPage('oldest', { kind: 'target', target: createdTarget });
    return { pages: [page], createdTarget };
  }
  const page = await readPage(replyOrder, position);
  if (command.kind !== 'created') return { pages: [page] };
  if (!page.items.length) throw new Error('原站未返回可确认的最新回复');
  return {
    pages: [page],
    createdTarget: replyLocationTarget(replyOrder === 'newest' ? page.items[0] : page.items.at(-1), page.currentPage)
  };
}

export function planReplyWriteUpdate(
  command: ReplyWrite,
  source: Source,
  position: ReplyPageParam,
  refreshedPage: ReplyPage
) {
  const deleted = command.kind === 'deleted' ? command : undefined;
  const edited =
    command.kind === 'edited'
      ? { commentId: command.target.commentId, contentMarkdown: command.contentMarkdown }
      : undefined;
  const confirmedEdit =
    edited && isDiscourseSource(source)
      ? findReplyLocation(refreshedPage.items, { commentId: edited.commentId })
      : undefined;

  function updateWindow(cached: ReplyWindow | undefined) {
    if (deleted && cached && position.kind === 'cursor') {
      const pages = mapReplyPages(cached.pages, deleted);
      return replaceReplyPage({ ...cached, pages }, position, refreshedPage);
    }
    const window = replaceReplyPage(cached, position, refreshedPage);
    if (position.kind !== 'cursor' || !cached) return window;
    const update = shouldApplyEditedReplyFallback(refreshedPage.items, edited, source)
      ? createEditedReplyUpdater(edited, source)
      : undefined;

    if (update) window.pages = mapReplyPages(window.pages, update);
    return window;
  }
  if (edited && confirmedEdit)
    return {
      edit: { reply: confirmedEdit, submitted: { ...edited, floor: confirmedEdit.floor } },
      updateWindow: undefined
    };
  return { edit: undefined, updateWindow };
}
