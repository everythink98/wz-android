import { mapChanged } from '@/domain/forum/mapChanged';
import type { Reply, Source } from '@/domain/forum/models';
import { nodeSeekMarkdownToHtml } from '@/sources/nodeseek/markdown';
import { extractNodeSeekVoteIds, prepareNodeSeekForumContent } from '@/sources/nodeseek/topicParser';

export { fillNodeSeekOpeningPolls, fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/nodeseek/topicParser';

/** Render a submission once. Each cached copy retains only the polls it already knows. */
export function createEditedReplyUpdater(
  { commentId, contentMarkdown }: { commentId: number; contentMarkdown: string },
  source: Source
): (replies: Reply[]) => Reply[] {
  if (source !== 'nodeseek' || !contentMarkdown.trim()) return (replies) => replies;
  const contentHtml = nodeSeekMarkdownToHtml(contentMarkdown);
  const pollIds = new Set(extractNodeSeekVoteIds(contentHtml));
  return (replies) =>
    mapChanged(replies, (reply) => {
      if (reply.commentId !== commentId) return reply;
      const polls = reply.polls?.filter((poll) => poll.id && pollIds.has(poll.id));
      const preparedContent = prepareNodeSeekForumContent(contentHtml, { polls, role: 'reply' });
      return {
        ...reply,
        contentHtml: preparedContent.contentHtml,
        contentMarkdown,
        polls,
        preparedContent
      };
    });
}

export { loadLinuxDoReplyEditSource } from '@/sources/linuxdo/actionClient';
export {
  cachedLinuxDoCategoryMinPostLength,
  linuxDoEditedReplyFromAction,
  readLinuxDoReplyEditTarget,
  readLinuxDoReplyTarget
} from '@/sources/linuxdo/reader';
export { extractYaohuoSid, yaohuoReplyDeleteIdentity } from '@/sources/yaohuo/actionRequest';
