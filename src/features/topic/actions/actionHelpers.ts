import { mapChanged } from '@/domain/forum/mapChanged';
import type { Reply, Source, Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { ReplyEditTarget } from '../model/types';

export function canSubmitReplyToTopic(topic: Topic | null): topic is Topic {
  return Boolean(
    topic &&
    sourceSupportsTopicAction(topic.source, 'reply') &&
    (topic.source !== 'linuxdo' || topic.canCreatePost === true)
  );
}

export function canVotePollOnTopic(topic: Topic | null): topic is Topic {
  return Boolean(topic && sourceSupportsTopicAction(topic.source, 'vote'));
}

export function topicReplyActionKey(topicKey: string) {
  return `reply:${topicKey}`;
}

export function topicEditReplyActionKey(topicKey: string, commentId: string | number) {
  return `edit-reply:${topicKey}:${commentId}`;
}

export function siteBookmarkActionKey(topic: Pick<Topic, 'id' | 'source'>) {
  const key = topicKey(topic);
  return topic.source === 'yaohuo'
    ? `yaohuo-favorite:${key}`
    : topicActionStateKey({
        topicKey: key,
        targetId: topic.id,
        action: topic.source === 'nodeseek' ? 'collection' : 'bookmark'
      });
}

export function siteBookmarkNeedsRead(
  topic: (Pick<Topic, 'source'> & Pick<TopicDetail, 'bookmarked' | 'bookmarkId'>) | null
) {
  return Boolean(
    topic &&
    (topic.source === 'yaohuo' || topic.source === 'linuxdo') &&
    (topic.bookmarked === undefined || (topic.source === 'linuxdo' && topic.bookmarked && !topic.bookmarkId))
  );
}

export function topicPollVoteActionKey(topicKey: string, poll: Pick<TopicPoll, 'id' | 'name' | 'postId'>) {
  // Discourse votes are addressed by post and name, even when the parsed id falls back to the name.
  const target =
    poll.postId && poll.name ? JSON.stringify([poll.postId, poll.name]) : poll.id || poll.name || poll.postId || 'poll';
  return `vote:${topicKey}:${target}`;
}

export function topicPollLockActionKey(topicKey: string, poll: Pick<TopicPoll, 'id' | 'name' | 'postId'>) {
  return 'lock:' + topicPollVoteActionKey(topicKey, poll);
}

export function shouldApplyEditedReplyFallback(
  replies: Reply[],
  edit: Pick<ReplyEditTarget, 'commentId' | 'contentMarkdown'> | undefined,
  source: Source
): edit is Pick<ReplyEditTarget, 'commentId' | 'contentMarkdown'> {
  return (
    source === 'nodeseek' &&
    Boolean(edit?.contentMarkdown.trim()) &&
    !replies.some((reply) => reply.commentId === edit?.commentId)
  );
}

export function markCurrentNodeSeekOwnRepliesUnlikable(replies: Reply[], currentUserId: number | null) {
  const cleanCurrentUserId = positiveId(currentUserId);
  if (!cleanCurrentUserId) {
    return replies;
  }
  return mapChanged(replies, (reply) => {
    if (String(reply.authorId || '').trim() !== cleanCurrentUserId) {
      return reply;
    }
    const canEdit = canEditNodeSeekReply(reply, cleanCurrentUserId);
    if (reply.canLike === false && reply.canEdit === canEdit) {
      return reply;
    }
    const next = { ...reply, canLike: false };
    if (canEdit) next.canEdit = true;
    else if (reply.canEdit !== false) delete next.canEdit;
    return next;
  });
}

export function canEditNodeSeekReply(reply: Reply, memberId?: string | number | null) {
  return Boolean(
    reply.commentId &&
    reply.contentMarkdown &&
    reply.canEdit !== false &&
    (reply.canEdit === true || (positiveId(memberId) && String(reply.authorId) === positiveId(memberId)))
  );
}

function positiveId(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(number) && number > 0 ? String(number) : '';
}
