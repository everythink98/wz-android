import { topicKey } from '@/domain/forum/entityKeys';
import type { Reply, Source, Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import type { ReplyEditTarget } from '../model/types';
import { isTopicAccessNotice } from '../model/topicOpeningPresentation';
import type { TopicActionDecisionRequest } from './topicActionDecision';

type Identity = Pick<Topic, 'source' | 'id'>;
type Ballot = Pick<TopicPoll, 'id' | 'postId' | 'name'>;
export const topicReplyActionKey = (key: string) => 'reply:' + key;
export const topicEditReplyActionKey = (key: string, id: string | number) => 'edit-reply:' + key + ':' + id;
export const siteBookmarkActionKey = (topic: Identity) => 'bookmark:' + topicKey(topic);
export const topicPollLockActionKey = ({ id }: Pick<Ballot, 'id'>) => 'lock:nodeseek:' + id;
export function topicPollVoteActionKey(topic: Identity, { id, postId, name }: Ballot) {
  if (topic.source === 'nodeseek') return 'vote:nodeseek:' + id;
  const poll =
    topic.source === 'linuxdo' && postId && (name || id)
      ? JSON.stringify([postId, name, id && id !== name ? id : undefined])
      : id || name || postId;
  return 'vote:' + topicKey(topic) + ':' + poll;
}

export function topicActionKey(topic: Topic, request: TopicActionDecisionRequest) {
  if (request.actionKey) return request.actionKey;
  const { action, poll, reply, target, interaction } = request;
  switch (action) {
    case 'bookmark':
      return siteBookmarkActionKey(topic);
    case 'reply':
      return topicReplyActionKey(topicKey(topic));
    case 'edit-reply':
      return reply?.commentId ? topicEditReplyActionKey(topicKey(topic), reply.commentId) : undefined;
    case 'vote':
      return poll && topicPollVoteActionKey(topic, poll);
    case 'manage-poll':
      return poll && topicPollLockActionKey(poll);
    case 'like':
    case 'boost':
      return target?.commentId
        ? topicActionStateKey({ topicKey: topicKey(topic), targetId: target.commentId, action: interaction ?? action })
        : undefined;
  }
}

export function siteBookmarkNeedsRead(
  topic: (Pick<Topic, 'source'> & Pick<TopicDetail, 'bookmarked' | 'bookmarkId'>) | null
) {
  return (
    (topic?.source === 'linuxdo' || topic?.source === 'yaohuo') &&
    (topic.bookmarked === undefined || (topic.bookmarked && !topic.bookmarkId))
  );
}

export function canSubmitReplyToTopic(topic: Topic | null): topic is Topic {
  return (
    !!topic &&
    sourceSupportsTopicAction(topic.source, 'reply') &&
    !topic.closed &&
    !topic.archived &&
    (topic.source === 'linuxdo' ? topic.canCreatePost === true : topic.canCreatePost !== false) &&
    !isTopicAccessNotice(topic)
  );
}

export function nodeSeekVoteMatches(original: TopicPoll, current: TopicPoll, choices: readonly string[]) {
  if (
    !original.id ||
    current.id !== original.id ||
    original.title !== current.title ||
    !!original.multiple !== !!current.multiple ||
    original.public !== current.public ||
    (original.min ?? 1) !== (current.min ?? 1) ||
    (original.multiple && (original.max ?? original.options.length) !== (current.max ?? current.options.length)) ||
    new Set(choices).size !== choices.length ||
    !choices.length
  )
    return false;
  function options(poll: TopicPoll) {
    if (
      poll.readonly ||
      poll.voted ||
      poll.closed ||
      choices.length < (poll.min ?? 1) ||
      choices.length > (poll.multiple ? (poll.max ?? poll.options.length) : 1)
    )
      return;
    const labels = new Map(poll.options.map((o) => [o.id, o.label]));
    if (labels.size === poll.options.length) return labels;
  }
  const before = options(original),
    after = options(current);
  return (
    !!before &&
    !!after &&
    choices.every(
      (id) =>
        Number.isSafeInteger(+id) && +id > 0 && String(+id) === id && before.has(id) && before.get(id) === after.get(id)
    )
  );
}

export function nodeSeekVoteResult(poll: TopicPoll, submitted: readonly string[]) {
  const selected = poll.options.filter((o) => o.selected).map((o) => o.id);
  if (!selected.length || !submitted.length) return { receipt: 'checked', message: '原站显示当前账号已投票' } as const;
  if (selected.length !== submitted.length || !selected.every((id) => submitted.includes(id)))
    return { receipt: 'checked', message: '原站记录与本次选择不一致' } as const;
  return { receipt: 'confirmed', message: '投票已提交' } as const;
}

type Edit = Pick<ReplyEditTarget, 'commentId' | 'contentMarkdown'>;
export function shouldApplyEditedReplyFallback(replies: Reply[], edit: Edit | undefined, source: Source): edit is Edit {
  return (
    source === 'nodeseek' && !!edit?.contentMarkdown.trim() && !replies.some((r) => r.commentId === edit.commentId)
  );
}
export function canEditNodeSeekReply(reply: Reply, memberId?: string | number | null) {
  return !!(
    reply.commentId &&
    reply.contentMarkdown &&
    reply.canEdit !== false &&
    (reply.canEdit || (memberId && reply.authorId === String(memberId)))
  );
}
export function markCurrentNodeSeekOwnRepliesUnlikable(replies: Reply[], currentUserId: number | null) {
  if (!currentUserId) return replies;
  let result = replies;
  replies.forEach((reply, index) => {
    if (reply.authorId !== String(currentUserId)) return;
    const canEdit = canEditNodeSeekReply(reply, currentUserId);
    if (reply.canLike === false && (!canEdit || reply.canEdit)) return;
    if (result === replies) result = replies.slice();
    result[index] = { ...reply, canLike: false, ...(canEdit ? { canEdit } : undefined) };
  });
  return result;
}
