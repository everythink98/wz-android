import type { Reply, ReplyLocationTarget, ReplyOrder, Source } from '@/domain/forum/models';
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
  type ReplyPage,
  type ReplyPageParam,
  type ReplyRefreshTarget,
  type ReplyWindow
} from '../model/replyPagination';
import type { ReplyRefreshCommand } from '../model/types';
import { shouldApplyEditedReplyFallback } from './actionHelpers';

export type ReplyWrite = Exclude<ReplyRefreshCommand, { kind: 'manual' | 'partial' }>;

export function replyCursorFor(current: ReplyWindow | undefined, target: ReplyRefreshTarget) {
  const page = current?.pages.find((page) => page.items.some((reply) => matchesReplyRefreshTarget(reply, target)));
  if (!page?.currentPage) return;
  const { position } = page;
  return replyCursor(page.currentPage, page.currentOffset, position.kind === 'cursor' ? position.endOffset : undefined);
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
  replyCount: number | undefined,
  replyOrder: ReplyOrder,
  position: ReplyPageParam,
  trace: DiagnosticTrace,
  readPage: (order: ReplyOrder, position: ReplyPageParam) => Promise<ReplyPage>
): Promise<{ pages: [ReplyPage]; createdTarget?: ReplyLocationTarget }> {
  if (command.kind !== 'created') {
    const page = await readPage(replyOrder, position);
    return { pages: [command.kind === 'deleted' ? removeReplyFromPage(page, command) : page] };
  }

  const target = command.createdTarget;
  if (target !== 'latest') {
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
  if (replyOrder === 'oldest' && (replyCount ?? 0) > 0) {
    const tail = await readPage('newest', { kind: 'start' });
    const createdTarget = replyLocationTarget(tail.items[0], tail.currentPage);
    if (!createdTarget) throw new Error('原站未返回可定位的最新回复');
    const page = await readPage('oldest', { kind: 'target', target: createdTarget });
    return { pages: [page], createdTarget };
  }
  const page = await readPage(replyOrder, position);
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
  const edited =
    command.kind === 'edited'
      ? { commentId: command.target.commentId, contentMarkdown: command.contentMarkdown }
      : undefined;
  const confirmedEdit =
    edited && isDiscourseSource(source)
      ? findReplyLocation(refreshedPage.items, { commentId: edited.commentId })
      : undefined;

  function updateWindow(cached: ReplyWindow | undefined) {
    const window = replaceReplyPage(cached, position, refreshedPage, command.kind === 'deleted');
    if (!edited || position.kind !== 'cursor' || !cached) return window;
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
