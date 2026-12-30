import type { CurrentUserReaction, ReactionSummary, Reply, TopicDetail } from './models';

export type DiscourseReactionStat = {
  id: string;
  label: string;
  value: number;
  imageUrl?: string;
};

export type DiscourseEmojiUrlMap = Record<string, string>;

export const EMPTY_DISCOURSE_EMOJI_URLS: DiscourseEmojiUrlMap = Object.freeze({});

const identifier = /[\p{Script=Latin}0-9_+]/u;

export function* emojiShortcodes(text: string, urls?: DiscourseEmojiUrlMap) {
  // Each URL bracket can look ahead only to the next opener or closer of its kind.
  // This preserves IPv6 and parenthesized paths without rescanning unmatched runs.
  // The catalog includes Latin names such as piñata. Chinese prose is a boundary.
  const tokens =
    /(?:\/\/|www\.)(?:\[[^\s[\]]+\]|\([^\s()]+\)|[^\s<>"'，。？！、）】)\]])+|\b\d{1,2}:\d{2}(?::\d{2}\b)?|:([\p{Script=Latin}0-9_+-]+(?::t[2-6])?):/giu;
  let boundary = -1;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const [label, code] = token;
    if (!code) {
      boundary = tokens.lastIndex;
      continue;
    }
    const start = token.index;
    const before = text[start - 1] || '';
    if (start !== boundary && (before === ':' || identifier.test(before))) continue;
    const standalone = !before || /\s/.test(before);
    if (identifier.test(text[tokens.lastIndex] || '')) {
      // Only a standalone prefix like " :unknown:key:" can share a colon.
      // Never turn an identifier like "配置:redis:key:" into a second candidate.
      if (standalone) boundary = --tokens.lastIndex;
      continue;
    }
    const name = code.toLowerCase();
    const accepted = !urls || Object.hasOwn(urls, name);
    // Unknown codes can continue an emoji sequence, but cannot start one inside prose.
    if (accepted || standalone || start === boundary) boundary = tokens.lastIndex;
    if (accepted) yield { start, label, name };
  }
}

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
