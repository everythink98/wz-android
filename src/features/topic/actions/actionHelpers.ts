import type { Reply, Source, Topic, TopicDetail, TopicPoll, UserIdentity } from '@/domain/forum/models';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import type { ReplyPage, ReplyPageParam } from '../model/replyPagination';
import type { ReplyEditTarget, ReplyRefreshTarget } from '../model/types';

type TopicActionTopic = Topic | TopicDetail;

export function currentTopicActionTopic(topicDetail: TopicDetail | null, selectedTopic: Topic | null) {
  return topicDetail || selectedTopic;
}

export function isNodeSeekActionTopic(
  topic: TopicActionTopic | null
): topic is TopicActionTopic & { source: 'nodeseek' } {
  return topic?.source === 'nodeseek';
}

export function isYaohuoActionTopic(topic: TopicActionTopic | null): topic is TopicActionTopic & { source: 'yaohuo' } {
  return topic?.source === 'yaohuo';
}

export function canSubmitReplyToTopic(topic: TopicActionTopic | null): topic is TopicActionTopic {
  return Boolean(
    topic &&
    sourceSupportsTopicAction(topic.source, 'reply') &&
    (topic.source !== 'linuxdo' || topic.canCreatePost === true)
  );
}

export function canVotePollOnTopic(topic: TopicActionTopic | null): topic is TopicActionTopic {
  return Boolean(topic && sourceSupportsTopicAction(topic.source, 'vote'));
}

export function topicReplyActionKey(topicKey: string) {
  return `reply:${topicKey}`;
}

export function topicEditReplyActionKey(topicKey: string, commentId: string | number) {
  return `edit-reply:${topicKey}:${commentId}`;
}

export function matchesReplyRefreshTarget(reply: Reply, target: ReplyRefreshTarget) {
  return target.kind === 'comment-id' ? reply.commentId === target.commentId : reply.deletePath === target.deletePath;
}

export function removeRepliesForRefresh(replies: Reply[], target?: ReplyRefreshTarget) {
  return target ? replies.filter((reply) => !matchesReplyRefreshTarget(reply, target)) : replies;
}

export function replaceConfirmedReplyBody(replies: Reply[], commentId: number, body: Reply, submittedMarkdown: string) {
  const existing = findReplyLocation(replies, { commentId });
  if (!existing) return replies;
  return replies.map((reply) =>
    reply === existing
      ? {
          ...reply,
          contentHtml: body.contentHtml,
          contentMarkdown: body.contentMarkdown ?? submittedMarkdown,
          preparedContent: body.preparedContent,
          quotedPosts: body.quotedPosts
        }
      : reply
  );
}

export function updateConfirmedReplyCaches(
  queryClient: QueryClient,
  keys: readonly QueryKey[],
  update: (replies: Reply[]) => Reply[],
  quotedReplyKey?: QueryKey
) {
  for (const queryKey of keys) {
    const state = queryClient.getQueryState<InfiniteData<ReplyPage, ReplyPageParam>>(queryKey);
    if (!state?.data) continue;
    const { data, dataUpdatedAt, isInvalidated } = state;
    const pages = data.pages.map((page) => {
      const items = update(page.items);
      return items === page.items ? page : { ...page, items };
    });
    if (pages.every((page, index) => page === data.pages[index])) continue;
    queryClient.setQueryData(queryKey, { ...data, pages }, { updatedAt: dataUpdatedAt });
    if (isInvalidated) void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
  }
  if (!quotedReplyKey) return;
  const quote = queryClient.getQueryState<Reply>(quotedReplyKey);
  if (!quote?.data) return;
  const [reply] = update([quote.data]);
  if (reply === quote.data) return;
  queryClient.setQueryData(quotedReplyKey, reply, { updatedAt: quote.dataUpdatedAt });
  if (quote.isInvalidated)
    void queryClient.invalidateQueries({ queryKey: quotedReplyKey, exact: true, refetchType: 'none' });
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
  return `vote:${topicKey}:${poll.id || poll.name || poll.postId || 'poll'}`;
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

export function markCurrentNodeSeekOwnRepliesUnlikable(
  replies: Reply[],
  currentUser: UserIdentity | undefined,
  currentUserId?: number | null
) {
  const cleanCurrentUserId =
    positiveId(currentUserId) || (currentUser?.source === 'nodeseek' ? String(currentUser.id || '').trim() : '');
  if (!cleanCurrentUserId) {
    return replies;
  }
  let changed = false;
  const next = replies.map((reply) => {
    if (!isCurrentNodeSeekReply(reply, currentUser, cleanCurrentUserId)) {
      return reply;
    }
    const canEdit = canEditNodeSeekReply(reply, cleanCurrentUserId);
    if (reply.canLike === false && reply.canEdit === canEdit) {
      return reply;
    }
    changed = true;
    if (canEdit) {
      return { ...reply, canEdit: true, canLike: false };
    }
    const nextReply = { ...reply };
    if (reply.canEdit !== false) delete nextReply.canEdit;
    return { ...nextReply, canLike: false };
  });
  return changed ? next : replies;
}

export function canEditNodeSeekReply(reply: Reply, memberId?: string | number | null) {
  return Boolean(
    reply.commentId &&
    reply.contentMarkdown &&
    reply.canEdit !== false &&
    (reply.canEdit === true || (positiveId(memberId) && String(reply.authorId) === positiveId(memberId)))
  );
}

function isCurrentNodeSeekReply(reply: Reply, currentUser: UserIdentity | undefined, currentUserId: string) {
  if (currentUser && currentUser.source !== 'nodeseek') {
    return false;
  }
  const replyAuthorId = String(reply.authorId || '').trim();
  return Boolean(replyAuthorId && currentUserId && replyAuthorId === currentUserId);
}

function positiveId(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(number) && number > 0 ? String(number) : '';
}
