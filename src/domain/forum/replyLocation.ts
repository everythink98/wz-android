import type { Reply, ReplyLocationTarget, TopicDetail } from './models';

export const NODESEEK_FLOORS_PER_PAGE = 10;

/** A page number can disprove a count but cannot identify the final floor on its own. */
export function nodeSeekReplyFloorLimit(topic: TopicDetail) {
  const { replyWatermark, replyCount, nodeSeekLastPage, replyHasMore } = topic;
  if (replyWatermark !== undefined && Number.isSafeInteger(replyWatermark) && replyWatermark > 0) return replyWatermark;
  if (replyCount === undefined || !Number.isSafeInteger(replyCount) || replyCount <= 0) return;
  const pages = Math.ceil(replyCount / NODESEEK_FLOORS_PER_PAGE);
  if ((replyHasMore && pages === 1) || (nodeSeekLastPage !== undefined && pages !== nodeSeekLastPage)) return;
  return replyCount;
}

export function matchesReplyLocation(reply: Reply, target: ReplyLocationTarget) {
  if (
    target.expectedAuthorUsername !== undefined &&
    (!target.expectedAuthorUsername.trim() ||
      (reply.authorId || reply.author).toLowerCase() !== target.expectedAuthorUsername.trim().toLowerCase())
  )
    return false;
  if (target.commentId !== undefined) return reply.commentId === target.commentId;
  return target.floor !== undefined && reply.floor === target.floor;
}

export function findReplyLocation(replies: readonly Reply[], target: ReplyLocationTarget) {
  let found: Reply | undefined;
  const identity = { ...target, expectedAuthorUsername: undefined };
  for (const reply of replies) {
    if (!matchesReplyLocation(reply, identity)) continue;
    if (
      found ||
      reply.replyLocationConflict === 'identity' ||
      (target.commentId === undefined && reply.replyLocationConflict === 'floor')
    )
      return undefined;
    found = reply;
  }
  return found && matchesReplyLocation(found, target) ? found : undefined;
}
