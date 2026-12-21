import type { Source, Reply, Topic } from '@/domain/forum/models';
import { topicKey } from '@/domain/reader/readerData';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { linuxDoPrivateConversationTarget } from '@/platform/query/forumReplySubmission';
import { matchesReplyRefreshTarget, type ReplyRefreshTarget, type ReplyWindow } from '../model/replyPagination';
import type { ReplyEditSnapshot, ReplyEditTarget } from '../model/types';
import { canEditNodeSeekReply } from './actionHelpers';

export const STALE_REPLY_EDIT_MESSAGE = '回复内容或编辑权限已变化。草稿已保留，请复制需要的内容后重新打开编辑。';

export function replyCursorFor(cache: ReplyWindow | undefined, target: ReplyRefreshTarget) {
  const page = cache?.pages.find((candidate) =>
    candidate.items.some((reply) => matchesReplyRefreshTarget(reply, target))
  );
  const pageNumber = Number(page?.currentPage ?? page?.requestedPage);
  const offset = page?.currentOffset ?? page?.requestedOffset ?? null;
  return Number.isSafeInteger(pageNumber) &&
    pageNumber > 0 &&
    (offset === null || (Number.isSafeInteger(offset) && Number(offset) >= 0))
    ? { kind: 'cursor' as const, page: pageNumber, offset: offset === null ? null : Number(offset) }
    : null;
}

function sameReplyEditSnapshot(left: ReplyEditSnapshot, right: ReplyEditSnapshot) {
  return (
    left.floor === right.floor &&
    left.author === right.author &&
    left.authorId === right.authorId &&
    left.authorUrl === right.authorUrl &&
    left.contentHtml === right.contentHtml &&
    left.createdAt === right.createdAt
  );
}

export function replyEditTargetIsCurrent(
  target: Omit<ReplyEditTarget, 'contentMarkdown'> & { contentMarkdown: string | undefined },
  ticket: WritableSessionTicket,
  source: Source,
  topicId: string,
  cachedReplies: ReplyWindow | undefined
) {
  if (
    target.topicId !== topicId ||
    target.ticket.source !== source ||
    target.ticket.source !== ticket.source ||
    target.ticket.identityKey !== ticket.identityKey ||
    target.ticket.sessionEpoch !== ticket.sessionEpoch
  ) {
    return false;
  }
  let matchingReply: Reply | undefined;
  for (const page of cachedReplies?.pages || []) {
    for (const reply of page.items) {
      if (reply.commentId !== target.commentId) continue;
      if (
        !(source === 'nodeseek'
          ? canEditNodeSeekReply(reply, ticket.identityKey.slice('nodeseek:'.length))
          : reply.canEdit === true) ||
        reply.replyLocationConflict === 'identity' ||
        (reply.contentMarkdown !== target.contentMarkdown && !(target.cachedReply && !reply.contentMarkdown)) ||
        (target.cachedReply && !sameReplyEditSnapshot(reply, target.cachedReply)) ||
        (matchingReply && !sameReplyEditSnapshot(reply, matchingReply))
      )
        return false;
      matchingReply = reply;
    }
  }
  return Boolean(matchingReply);
}

export function canDeleteTopicReply(
  source: Source | undefined,
  reply: Reply | undefined,
  session: SiteSessionViewModels['yaohuo']
) {
  if (source !== 'yaohuo' || !reply?.commentId) return reply?.canDelete === true;
  const userId = session.currentUser?.id;
  return Boolean(
    session.isLoggedIn &&
    userId &&
    (userId === reply.authorId || (reply.deletePath && reply.yaohuoDeleteViewerId === userId))
  );
}

export function topicReplyTargetKey(topic: Topic, edit: ReplyEditTarget | null) {
  if (topic.source === 'linuxdo' && (edit?.isPrivateMessage ?? ('isPrivateMessage' in topic && topic.isPrivateMessage)))
    return linuxDoPrivateConversationTarget(topic.id);
  const key = topicKey(topic);
  return edit ? 'topic-edit-reply:' + key + ':' + edit.commentId : 'topic-reply:' + key;
}
