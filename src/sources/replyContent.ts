import type { Reply, Source } from '@/domain/forum/models';
import { nodeSeekMarkdownToHtml } from '@/sources/nodeseek/markdown';
import { extractNodeSeekVoteIds, prepareNodeSeekForumContent } from '@/sources/nodeseek/topicParser';

export { fillNodeSeekReplyPolls } from '@/sources/nodeseek/topicParser';

export function applyEditedReplyContent(
  replies: Reply[],
  edit: { commentId: number; contentMarkdown: string },
  source: Source
) {
  if (source !== 'nodeseek') {
    return replies;
  }
  const { contentMarkdown } = edit;
  if (!contentMarkdown.trim()) {
    return replies;
  }
  let changed = false;
  const contentHtml = nodeSeekMarkdownToHtml(contentMarkdown);
  const pollIds = new Set(extractNodeSeekVoteIds(contentHtml));
  const next = replies.map((reply) => {
    if (reply.commentId !== edit.commentId) {
      return reply;
    }
    changed = true;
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
  return changed ? next : replies;
}

export { loadLinuxDoReplyEditSource } from '@/sources/linuxdo/actionClient';
export {
  cachedLinuxDoCategoryMinPostLength,
  linuxDoEditedReplyFromAction,
  readLinuxDoReplyEditTarget,
  readLinuxDoReplyTarget
} from '@/sources/linuxdo/reader';
export { extractYaohuoSid, yaohuoReplyDeleteIdentity } from '@/sources/yaohuo/actionRequest';
