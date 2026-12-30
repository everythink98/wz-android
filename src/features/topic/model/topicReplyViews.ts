import { notifyManager, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { mapChanged } from '@/domain/forum/mapChanged';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import type { Reply, ReplyBody, TopicDetail } from '@/domain/forum/models';
import { getQueryEntry, markQueryStale, projectQueryData } from '@/platform/query/queryEntry';
import { authenticatedReadAt, type ForumReadPlans } from '@/domain/forum/readPlan';
import { forumQueryKeys, forumReplyWindowKeys } from '@/platform/query/serverState';
import {
  mapReplyPages,
  removeReplyFromDetail,
  topicHasCompleteReplies,
  type ReplyDeletion,
  type ReplyPageChange,
  type ReplyWindow
} from './replyPagination';
import type { ReplyEditTarget } from './types';

type ReplyScope = {
  detailKey: QueryKey;
  repliesReadPlanScope: string;
  quotedReplyKey?: QueryKey;
};
export type ReplyViewKeys = ReplyScope & { repliesKey: QueryKey };

export function replyQuoteKey(access: ForumReadPlans<'topic' | 'reply'>, topicId: string, floor?: number) {
  if (floor && access.reply.source === 'linuxdo' && authenticatedReadAt(access.reply, access.topic.sessionEpoch))
    return forumQueryKeys.reply(access.reply, topicId, floor);
}

type ReplyUpdate = (replies: Reply[]) => Reply[];
type ReplyTotals = { totalCount?: number; replyWatermark?: number };

// A write owns the access scope. Windows may mount or disappear while it is in flight.
function windowKeys(client: QueryClient, scope: ReplyScope, includeStaged = false) {
  return forumReplyWindowKeys(client, scope.detailKey, scope.repliesReadPlanScope, includeStaged);
}

export function markReplyWindowsStale(client: QueryClient, scope: ReplyScope) {
  for (const key of windowKeys(client, scope)) markQueryStale(client, key);
}

export function updateReplyWindows(
  client: QueryClient,
  scope: ReplyScope,
  update: ReplyPageChange,
  confirmedTarget?: string
) {
  for (const key of windowKeys(client, scope, Boolean(confirmedTarget))) {
    projectQueryData<ReplyWindow>(
      client,
      key,
      (data) => {
        const pages = mapReplyPages(data.pages, update);
        return pages === data.pages ? data : { ...data, pages };
      },
      confirmedTarget
    );
  }
}

// One post can occur in the opening, an embedded seed and several live or staged windows.
export function updatePostViews(
  client: QueryClient,
  scope: ReplyScope,
  commentId: number,
  change: <T extends TopicDetail | Reply>(post: T) => T,
  confirmedTarget?: string
) {
  const update = <T extends TopicDetail | Reply>(post: T) => (post.commentId === commentId ? change(post) : post);
  const rows = (items: Reply[]) => mapChanged(items, update);
  notifyManager.batch(() => {
    projectQueryData<TopicDetail>(
      client,
      scope.detailKey,
      (current) => {
        const opening = update(current);
        const replies = rows(opening.replies);
        return replies === opening.replies ? opening : { ...opening, replies };
      },
      confirmedTarget
    );
    updateReplyWindows(client, scope, rows, confirmedTarget);
  });
}

export function commitReplySnapshot(
  client: QueryClient,
  detailKey: QueryKey,
  { totalCount, replyWatermark }: ReplyTotals,
  update?: ReplyUpdate,
  confirmedTarget?: string
) {
  projectQueryData<TopicDetail>(
    client,
    detailKey,
    (detail) => {
      const replies = update ? update(detail.replies) : detail.replies;
      const replyCount =
        totalCount !== undefined && Number.isSafeInteger(totalCount) && totalCount >= 0
          ? totalCount
          : detail.replyCount;
      const watermark =
        replyWatermark !== undefined && Number.isSafeInteger(replyWatermark) && replyWatermark >= 0
          ? replyWatermark
          : detail.replyWatermark;
      if (replies === detail.replies && replyCount === detail.replyCount && watermark === detail.replyWatermark)
        return detail;
      return { ...detail, replies, replyCount, replyWatermark: watermark };
    },
    confirmedTarget
  );
  markQueryStale(client, detailKey);
}

export function commitReplyDeletion(client: QueryClient, scope: ReplyViewKeys, deletion: ReplyDeletion) {
  const { target } = deletion;
  const identity = target.kind === 'comment-id' ? 'reply:' + target.commentId : 'delete-path:' + target.deletePath;
  const opening = client.getQueryState<TopicDetail>(scope.detailKey);
  const window = client.getQueryState<ReplyWindow>(scope.repliesKey);
  // A reply read can publish a newer total while leaving the opening rows untouched.
  const pages = opening?.isInvalidated && !window?.isInvalidated ? window?.data?.pages : undefined;
  notifyManager.batch(() => {
    updateReplyWindows(client, scope, deletion, identity);
    markReplyWindowsStale(client, scope);
    if (scope.quotedReplyKey && target.kind === 'comment-id') {
      const quote = getQueryEntry<Reply>(client, scope.quotedReplyKey);
      if (quote && (!quote.state.data || quote.state.data.commentId === target.commentId)) quote.reset();
    }
    projectQueryData<TopicDetail>(
      client,
      scope.detailKey,
      (detail) =>
        removeReplyFromDetail(
          detail,
          deletion,
          detail === opening?.data || !topicHasCompleteReplies(detail) ? pages : undefined
        ),
      identity
    );
  });
}

// An omitted body field clears the old value. Author, interactions and permissions belong to each view.
type BodyRevision = { readonly [K in keyof Required<ReplyBody>]: ReplyBody[K] };
type ConfirmedEdit = {
  submitted: Pick<ReplyEditTarget, 'commentId' | 'floor' | 'contentMarkdown'>;
  reply: Reply;
};

export function commitReplyEdit(
  client: QueryClient,
  scope: ReplyScope,
  { submitted, reply }: ConfirmedEdit,
  isCurrent: () => boolean,
  totals: ReplyTotals = {}
) {
  const { commentId } = submitted;
  if (!isCurrent() || reply.commentId !== commentId) return false;
  const body: BodyRevision = {
    contentMarkdown: reply.contentMarkdown ?? submitted.contentMarkdown,
    contentHtml: reply.contentHtml,
    preparedContent: reply.preparedContent,
    quotedPosts: reply.quotedPosts,
    polls: reply.polls
  };
  const fields = Object.keys(body) as (keyof BodyRevision)[];
  const identity = 'reply:' + commentId;
  const replace = (items: Reply[]) => {
    const target = findReplyLocation(items, { commentId });
    if (!target || fields.every((field) => target[field] === body[field])) return items;
    return items.map((item) => (item === target ? { ...item, ...body } : item));
  };
  notifyManager.batch(() => {
    updateReplyWindows(client, scope, replace, identity);
    if (scope.quotedReplyKey && submitted.floor === reply.floor) {
      projectQueryData<Reply>(client, scope.quotedReplyKey, (item) => replace([item])[0], identity);
    }
    commitReplySnapshot(client, scope.detailKey, totals, replace, identity);
  });
  return true;
}
