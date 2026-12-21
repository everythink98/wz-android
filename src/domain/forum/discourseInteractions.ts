import { findClusterBreak } from '@marijn/find-cluster-break';
import type { Reply } from './models';
import type { DiscourseEmojiUrlMap } from './discourseReactions';

export type DiscourseInteractionPatch = Partial<
  Pick<Reply, 'currentUserReaction' | 'reactionSummary' | 'likeCount' | 'liked' | 'canLike' | 'siteExtension'>
>;

export type DiscoursePostCheck =
  { kind: 'set-like' | 'toggle-reaction' | 'create-boost' } | { kind: 'delete-boost'; boostId: number };

// A matching post identifies the target. The operation determines what the viewer must be able to confirm.
export function canReconcileDiscoursePost(check: DiscoursePostCheck, reply: Reply) {
  switch (check.kind) {
    case 'set-like':
      return typeof reply.liked === 'boolean';
    case 'toggle-reaction':
      return reply.currentUserReaction !== undefined;
    case 'create-boost':
    case 'delete-boost': {
      const { boosts, boostCount, canBoost } = reply.siteExtension ?? {};
      if (!boosts) return false;
      if (check.kind === 'delete-boost' && boosts.some((boost) => boost.id === check.boostId)) return true;
      if (boostCount !== undefined && boosts.length !== boostCount) return false;
      return check.kind === 'delete-boost' || typeof canBoost === 'boolean';
    }
  }
}

export function discourseReactionPreview(
  post: Pick<Reply, 'currentUserReaction' | 'reactionSummary' | 'liked' | 'likeCount'>,
  reactionId: string,
  reactionForLike: string
): DiscourseInteractionPatch {
  const previousId =
    post.currentUserReaction?.id ?? (post.currentUserReaction === undefined && post.liked ? reactionForLike : null);
  const nextId = previousId === reactionId ? null : reactionId;
  const counts = new Map((post.reactionSummary || []).map(({ id, count }) => [id, count]));
  if (!counts.size && post.likeCount && post.likeCount > 0) counts.set(reactionForLike, post.likeCount);
  if (previousId) counts.set(previousId, Math.max(0, (counts.get(previousId) || 0) - 1));
  if (nextId) counts.set(nextId, (counts.get(nextId) || 0) + 1);
  return {
    currentUserReaction: nextId ? { id: nextId, canUndo: true } : null,
    reactionSummary: [...counts].flatMap(([id, count]) => (count > 0 ? [{ id, count }] : [])),
    ...(typeof post.likeCount === 'number' && {
      likeCount: Math.max(
        0,
        post.likeCount + Number(nextId === reactionForLike) - Number(previousId === reactionForLike)
      )
    }),
    liked: nextId === reactionForLike
  };
}

export type DiscourseInteractionConfig = {
  reactionsEnabled: boolean;
  enabledReactions: string[];
  reactionForLike: string;
  boostsEnabled: boolean;
  maxBoostsPerPost: number;
};

export function discourseBoostStats(content: string, emojiUrls: DiscourseEmojiUrlMap) {
  let emojiCount = 0;
  const text = content.trim().replace(/:([a-z0-9_+-]+)(?::t\d)?:/g, (shortcode, name: string) => {
    if (!Object.hasOwn(emojiUrls, name)) return shortcode;
    emojiCount += 1;
    return '\uFFFC';
  });
  let length = 0;
  for (let start = 0; start < text.length; length += 1) {
    const end = findClusterBreak(text, start);
    const cluster = text.slice(start, end);
    if (/[\p{Extended_Pictographic}\p{Regional_Indicator}]|[0-9#*]\uFE0F?\u20E3/u.test(cluster)) emojiCount += 1;
    start = end;
  }
  return { length, emojiCount, valid: length > 0 && length <= 16 && emojiCount <= 5 && content.length <= 1000 };
}
