import { mapChanged } from '@/domain/forum/mapChanged';
import type { Reply, Source } from '@/domain/forum/models';
import { nodeSeekReplyEdit } from '@/sources/nodeseek/topicParser';

export { fillNodeSeekOpeningPolls, fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/nodeseek/topicParser';

/** Render a submission once. Each cached copy retains only the polls it already knows. */
export function createEditedReplyUpdater(
  { commentId, contentMarkdown }: { commentId: number; contentMarkdown: string },
  source: Source
): (replies: Reply[]) => Reply[] {
  if (source !== 'nodeseek' || !contentMarkdown.trim()) return (replies) => replies;
  const prepare = nodeSeekReplyEdit(contentMarkdown);
  return (replies) =>
    mapChanged(replies, (reply) =>
      reply.commentId === commentId ? { ...reply, contentMarkdown, ...prepare(reply.polls) } : reply
    );
}

export { loadLinuxDoReplyEditSource } from '@/sources/linuxdo/actionClient';
export {
  linuxDoEditedReplyFromAction,
  readLinuxDoReplyEditTarget,
  readLinuxDoReplyTarget
} from '@/sources/linuxdo/topic';
export { extractYaohuoSid, yaohuoReplyDeleteIdentity } from '@/sources/yaohuo/actionRequest';
