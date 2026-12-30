import type { Reply, Source, TopicDetail } from '@/domain/forum/models';
import { nodeSeekAuthorId, userFromReply, userFromTopic } from '@/domain/forum/userNavigation';
import { type createReplySearchCache, filterRepliesByQuery } from './replySearch';
import type { ReplyFilter } from './types';
import { replyPreviewImages } from './replyListModel';

export function filterTopicReplies({
  commentQuery,
  replyFilter,
  source,
  topicDetail,
  topicReplies,
  searchCache
}: {
  commentQuery: string;
  replyFilter: ReplyFilter;
  source: Source;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  searchCache?: ReturnType<typeof createReplySearchCache>;
}) {
  searchCache?.retain(topicReplies);
  let replies = topicReplies;
  if (replyFilter === 'author') {
    if (source === 'linuxdo') {
      const owner = topicDetail && userFromTopic(topicDetail)?.username?.toLowerCase();
      replies = owner
        ? replies.filter(
            (reply) => (reply.authorId?.trim() || userFromReply(reply, source)?.username)?.toLowerCase() === owner
          )
        : [];
    } else if (topicDetail) {
      const ownerId = source === 'nodeseek' ? userFromTopic(topicDetail)?.id : topicDetail.authorId?.trim();
      replies = replies.filter((reply) => {
        const replyId =
          source === 'nodeseek' ? nodeSeekAuthorId(reply.authorId, reply.authorUrl) : reply.authorId?.trim();
        return ownerId && replyId
          ? ownerId === replyId
          : Boolean(topicDetail.author) && reply.author === topicDetail.author;
      });
    }
  } else if (replyFilter === 'images') {
    replies = filterRepliesWithImages(replies, source);
  }
  return filterRepliesByQuery(replies, commentQuery, searchCache);
}

export function filterRepliesWithImages(replies: Reply[], source: Source) {
  return replies.filter((reply) => replyPreviewImages(reply, source).length > 0);
}
