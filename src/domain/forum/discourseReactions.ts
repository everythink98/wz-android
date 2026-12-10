import type { CurrentUserReaction, ReactionSummary, Reply, TopicDetail } from './models';

export type DiscourseReactionStat = {
  id: string;
  label: string;
  value: number;
  imageUrl?: string;
};

export type DiscourseEmojiUrlMap = Record<string, string>;

function reactionLabel(id: string) {
  return id.replace(/_/g, ' ');
}

function reactionStat(reaction: ReactionSummary, emojiUrls: DiscourseEmojiUrlMap): DiscourseReactionStat {
  const imageUrl = emojiUrls[reaction.id];
  return {
    id: reaction.id,
    label: reactionLabel(reaction.id),
    value: reaction.count,
    ...(imageUrl ? { imageUrl } : {})
  };
}

export function discourseReactionStats(
  item: Pick<Reply | TopicDetail, 'reactionSummary' | 'likeCount' | 'currentUserReaction'>,
  emojiUrls: DiscourseEmojiUrlMap = {}
) {
  const reactions = item.reactionSummary || [];
  const hasHeartReaction = reactions.some((reaction) => reaction.id === 'heart');
  const likeCount = item.likeCount;
  return [
    item.currentUserReaction === undefined && !hasHeartReaction && typeof likeCount === 'number' && likeCount > 0
      ? reactionStat({ id: 'heart', count: likeCount }, emojiUrls)
      : null,
    ...reactions.map((reaction) => reactionStat(reaction, emojiUrls))
  ].filter((stat): stat is DiscourseReactionStat => Boolean(stat));
}

export function linuxDoReactionStats(
  item: Pick<Reply | TopicDetail, 'siteExtension' | 'reactionSummary' | 'likeCount' | 'currentUserReaction'>,
  emojiUrls: DiscourseEmojiUrlMap = {}
) {
  const boostCount = item.siteExtension?.boostCount;
  return [
    ...discourseReactionStats(item, emojiUrls),
    typeof boostCount === 'number' && boostCount > 0 && !item.siteExtension?.boosts?.length
      ? { id: 'boost', label: '加电', value: boostCount }
      : null
  ].filter((stat): stat is DiscourseReactionStat => Boolean(stat));
}

export function canToggleDiscourseLike(
  item: { canLike?: boolean; liked?: boolean; currentUserReaction?: CurrentUserReaction | null } | null | undefined
) {
  if (item?.currentUserReaction) return item.currentUserReaction.canUndo;
  return item?.canLike === true;
}
