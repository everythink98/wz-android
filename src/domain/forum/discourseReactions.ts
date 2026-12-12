import type { CurrentUserReaction, ReactionSummary, Reply, TopicDetail } from './models';

export type DiscourseReactionStat = {
  id: string;
  label: string;
  value: number;
  imageUrl?: string;
};

export type DiscourseEmojiUrlMap = Record<string, string>;

export const EMPTY_DISCOURSE_EMOJI_URLS: DiscourseEmojiUrlMap = Object.freeze({});

function reactionStat(reaction: ReactionSummary, emojiUrls: DiscourseEmojiUrlMap): DiscourseReactionStat {
  const imageUrl = emojiUrls[reaction.id];
  return {
    id: reaction.id,
    label: reaction.id.replace(/_/g, ' '),
    value: reaction.count,
    ...(imageUrl ? { imageUrl } : {})
  };
}

export function discourseReactionStats(
  item: Pick<Reply | TopicDetail, 'reactionSummary' | 'likeCount' | 'currentUserReaction'>,
  emojiUrls = EMPTY_DISCOURSE_EMOJI_URLS
) {
  const { likeCount, reactionSummary } = item;
  const stats: DiscourseReactionStat[] = [];
  if (
    item.currentUserReaction === undefined &&
    typeof likeCount === 'number' &&
    likeCount > 0 &&
    !reactionSummary?.some(({ id }) => id === 'heart')
  ) {
    stats.push(reactionStat({ id: 'heart', count: likeCount }, emojiUrls));
  }
  if (reactionSummary) {
    for (const reaction of reactionSummary) stats.push(reactionStat(reaction, emojiUrls));
  }
  return stats;
}

export function linuxDoReactionStats(
  item: Pick<Reply | TopicDetail, 'siteExtension' | 'reactionSummary' | 'likeCount' | 'currentUserReaction'>,
  emojiUrls?: DiscourseEmojiUrlMap
) {
  const stats = discourseReactionStats(item, emojiUrls);
  const boostCount = item.siteExtension?.boostCount;
  if (typeof boostCount === 'number' && boostCount > 0 && !item.siteExtension?.boosts?.length) {
    stats.push({ id: 'boost', label: '加电', value: boostCount });
  }
  return stats;
}

export function canToggleDiscourseLike(
  item: { canLike?: boolean; liked?: boolean; currentUserReaction?: CurrentUserReaction | null } | null | undefined
) {
  if (item?.currentUserReaction) return item.currentUserReaction.canUndo;
  return item?.canLike === true;
}
