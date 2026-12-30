import { yaohuoChoice, chosenYaohuoOption } from './topicPollDisplay';
import { mapChanged } from './mapChanged';
import type { Reply, Source, TopicDetail, TopicPoll } from './models';
import { prepareReplyContent, prepareTopicContent } from './topicContentSplit';

export type InteractionType = 'upvote' | 'like' | 'dislike';
type TopicActionStateKind = InteractionType | 'boost' | 'collection' | 'bookmark';

type InteractionPatch = {
  commentId: number;
  type: InteractionType;
  active: boolean;
  count: number | undefined;
};

export const nodeSeekInteractionFields = {
  upvote: ['upvoted', 'upvoteCount'],
  like: ['liked', 'likeCount'],
  dislike: ['disliked', 'dislikeCount']
} as const;

export function topicActionStateKey({
  topicKey,
  targetId,
  action
}: {
  topicKey: string;
  targetId: string | number;
  action: TopicActionStateKind;
}) {
  // Reactions and boosts share the same post snapshot.
  return `${topicKey}:${targetId}:${action === 'boost' ? 'like' : action}`;
}

function nextCount(value: number | undefined, delta: number) {
  if (typeof value !== 'number') {
    return delta > 0 ? delta : undefined;
  }
  return Math.max(0, value + delta);
}

function applyInteractionFields<T extends TopicDetail | Reply>(item: T, patch: InteractionPatch): T {
  if (item.commentId !== patch.commentId) {
    return item;
  }
  const [activeField, countField] = nodeSeekInteractionFields[patch.type];
  if (item[activeField] === patch.active && item[countField] === patch.count) return item;
  return { ...item, [activeField]: patch.active, [countField]: patch.count };
}

export function applyInteractionToTopic<T extends TopicDetail | null>(topic: T, patch: InteractionPatch): T {
  if (!topic) return topic;
  const opening = applyInteractionFields(topic, patch);
  const replies = applyInteractionToReplies(topic.replies, patch);
  return (replies === topic.replies ? opening : { ...opening, replies }) as T;
}

export function applyInteractionToReplies(replies: Reply[], patch: InteractionPatch) {
  return mapChanged(replies, (reply) => applyInteractionFields(reply, patch));
}

export function applyBookmarkToTopic<T extends TopicDetail | null>(
  topic: T,
  patch: { bookmarked: boolean; bookmarkId?: number }
): T {
  if (!topic) {
    return topic;
  }
  return {
    ...topic,
    bookmarked: patch.bookmarked,
    bookmarkId: patch.bookmarked ? patch.bookmarkId : undefined
  } as T;
}

export function applyNodeSeekCollectionToTopic<T extends TopicDetail | null>(
  topic: T,
  patch: { collected: boolean; count: number | undefined }
): T {
  if (!topic || (topic.collected === patch.collected && topic.collectionCount === patch.count)) return topic;
  return { ...topic, collected: patch.collected, collectionCount: patch.count } as T;
}

export type NodeSeekPollPatch = {
  kind: 'vote' | 'lock';
  pollId: string;
  optionIds?: readonly string[];
  poll?: TopicPoll;
};

// A vote and a lock can settle in either order. Neither receipt owns the card's
// title, option layout or the other action's result.
export function mergeNodeSeekPoll(current: TopicPoll, patch: NodeSeekPollPatch): TopicPoll {
  if (current.id !== patch.pollId) return current;
  if (patch.kind === 'lock') return current.closed ? current : { ...current, closed: true };
  const options = mapChanged(current.options, (option) => {
    const observed = patch.poll?.options.find(({ id }) => id === option.id);
    const selected = patch.poll ? Boolean(observed?.selected) : Boolean(patch.optionIds?.includes(option.id));
    const count = observed?.count ?? option.count;
    if (selected === option.selected && count === option.count) return option;
    return { ...option, selected, ...(count !== undefined && { count }) };
  });
  const participantCount = patch.poll?.participantCount ?? current.participantCount;
  if (current.voted && options === current.options && participantCount === current.participantCount) return current;
  return { ...current, voted: true, options, ...(participantCount !== undefined && { participantCount }) };
}

export type PostVote = {
  target: TopicPoll;
  optionIds: readonly string[];
  confirmedPoll?: TopicPoll;
  yaohuo?: { topicId: string; identityKey: string };
};
export type PollVotePatch = PostVote | NodeSeekPollPatch;

function mergePostVote(poll: TopicPoll, patch: PostVote) {
  const { target, confirmedPoll, yaohuo } = patch;
  if (target.postId && target.postId !== poll.postId) return poll;
  if (target.name && target.name !== poll.name) return poll;
  if (target.id ? target.id !== poll.id : !target.name || target.name !== poll.name) return poll;
  if (yaohuo && poll.viewerId && yaohuo.identityKey !== 'yaohuo:' + poll.viewerId) return poll;
  if (yaohuo && confirmedPoll?.viewerId && yaohuo.identityKey !== 'yaohuo:' + confirmedPoll.viewerId) return poll;

  // A read can already include this vote. Keep its newer totals, closure and
  // option order. Supply only the choice when the site did not return it.
  if (poll.voted && poll.options.some((option) => option.selected)) return poll;
  let ids = confirmedPoll
    ? confirmedPoll.options.filter((option) => option.selected).map((option) => option.id)
    : patch.optionIds;
  if (poll.voted && yaohuo) {
    const choice = yaohuoChoice(confirmedPoll ?? target, ids);
    const selected = choice && chosenYaohuoOption(yaohuo.topicId, poll, choice);
    if (selected) ids = [selected.id];
  }
  // A verified Yaohuo result page replaces the ballot's numeric option IDs with result row IDs.
  const resultPage = yaohuo && confirmedPoll?.voted && confirmedPoll.id === poll.id && !poll.voted;
  if (!resultPage && !ids.every((id) => poll.options.some((option) => option.id === id))) return poll;
  if (confirmedPoll && !poll.voted) return { ...poll, ...confirmedPoll, ...(poll.closed && { closed: true }) };
  if (!ids.length) return poll;
  const options = mapChanged(poll.options, (option) => {
    const selected = ids.includes(option.id);
    if (option.selected === selected) return option;
    return {
      ...option,
      selected,
      ...(selected && !poll.voted && typeof option.count === 'number' && { count: nextCount(option.count, 1) })
    };
  });
  return {
    ...poll,
    voted: true,
    options,
    ...(!poll.voted &&
      typeof poll.participantCount === 'number' && { participantCount: nextCount(poll.participantCount, 1) })
  };
}
function applyPollVoteToPolls(polls: TopicDetail['polls'], patch: PollVotePatch) {
  if (!polls?.length) return polls;
  return mapChanged(polls, (poll) => ('kind' in patch ? mergeNodeSeekPoll(poll, patch) : mergePostVote(poll, patch)));
}

export function applyPollVoteToTopic<T extends TopicDetail | null>(topic: T, patch: PollVotePatch): T {
  if (!topic) return topic;
  const polls = applyPollVoteToPolls(topic.polls, patch);
  const replies = applyPollVoteToReplies(topic.replies, patch, topic.source);
  if (polls === topic.polls) return (replies === topic.replies ? topic : { ...topic, replies }) as T;
  return prepareTopicContent({ ...topic, polls, replies }) as T;
}

export function applyPollVoteToReplies(replies: Reply[], patch: PollVotePatch, source: Source) {
  return mapChanged(replies, (reply) => {
    const polls = applyPollVoteToPolls(reply.polls, patch);
    return polls === reply.polls ? reply : prepareReplyContent({ ...reply, polls }, source);
  });
}
