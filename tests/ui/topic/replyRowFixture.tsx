import type { ComponentProps } from 'react';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReplyItem } from '@/features/topic/components/ReplyItem';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { createTopicStyles } from '@/features/topic/styles';
import {
  buildVirtualizedReplyItems as buildVirtualizedReplyItemsFromPlan,
  getReplyKey
} from '@/features/topic/model/replyListModel';
import { prepareReplyContent, type CompiledForumContentRow } from '@/domain/forum/topicContentSplit';
import type { Reply, Source } from '@/domain/forum/models';
import type { TopicActionDecision, TopicActionDecisionFor } from '@/features/topic/actions/topicActionDecision';

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styles = createTopicStyles(theme, resolveReaderStyleSettings(readerData.settings));

function buildVirtualizedReplyItems(options: Parameters<typeof buildVirtualizedReplyItemsFromPlan>[0]) {
  const source = options.source;
  if (!source) return buildVirtualizedReplyItemsFromPlan(options);
  return buildVirtualizedReplyItemsFromPlan({
    ...options,
    loadedQuotedReplies: Object.fromEntries(
      Object.entries(options.loadedQuotedReplies).map(([key, reply]) => [
        key,
        prepareReplyContent(reply, key.split(':')[0] as Source)
      ])
    ),
    replies: options.replies.map((reply) => prepareReplyContent(reply, source)),
    repliesByFloor: new Map(
      [...options.repliesByFloor].map(([floor, reply]) => [floor, prepareReplyContent(reply, source)])
    )
  });
}

const deniedDecision = (reason: TopicActionDecision['reason']): TopicActionDecision => ({
  allowed: false,
  reason
});

const allowReplyTargetActions: TopicActionDecisionFor = ({ action, reply }) => {
  const allowed =
    action === 'edit-reply'
      ? reply?.canEdit === true
      : action === 'delete-reply'
        ? reply?.canDelete === true
        : reply?.canLike !== false;
  return allowed ? { allowed: true, reason: 'allowed' } : deniedDecision('object-forbidden');
};

function exampleReply(): Reply {
  return {
    author: 'alice',
    commentId: 22,
    contentHtml: '<p>正文内容</p>',
    createdAt: '2026-07-14T01:02:03.000Z',
    floor: 2,
    isOp: true,
    quotedPosts: [
      {
        reference: { source: 'nodeseek', topicId: 'topic-1', postNumber: 1 },
        author: { label: 'quoted-user', username: 'quoted-user' }
      }
    ],
    replyTarget: { floor: 1, author: { name: 'bob', username: 'bob' } },
    upvoteCount: 3,
    likeCount: 4,
    dislikeCount: 1
  };
}

type ReplyProps = ComponentProps<typeof ReplyItem>;
type FullReplyRow = Extract<ReplyProps['row'], { type: 'reply' }>;
type ReplyFixture = Partial<
  ReplyProps['display'] &
    Pick<FullReplyRow, 'bodyContent' | 'reply' | 'replyFloor'> &
    Pick<ReplyProps, 'row' | 'isTerminal'>
> & {
  actions?: Partial<ReplyProps['actions']>;
  quotes?: Partial<ReplyProps['quotes']>;
};

const ignoreAction = () => undefined;

function replyProps({
  reply = exampleReply(),
  replyFloor = 2,
  bodyContent,
  row = { type: 'reply', key: getReplyKey(reply), reply, replyFloor, bodyContent },
  actions,
  quotes,
  isTerminal,
  ...display
}: ReplyFixture = {}): ReplyProps {
  return {
    row,
    isTerminal,
    display: {
      contentWidth: 720,
      query: '',
      source: 'nodeseek',
      topicBaseUrl: 'https://www.nodeseek.com/post-1-1',
      topicId: 'topic-1',
      topicAuthor: 'alice',
      topicStateKey: 'nodeseek:topic-1',
      styles,
      theme,
      ...display
    },
    actions: {
      actionBusy: false,
      decisionFor: allowReplyTargetActions,
      onDeleteReply: ignoreAction,
      onEditReply: ignoreAction,
      onInteract: ignoreAction,
      onLocateReply: ignoreAction,
      onOpenTopic: ignoreAction,
      onOpenUser: ignoreAction,
      onReplyToFloor: ignoreAction,
      onTogglePollSelection: ignoreAction,
      onToggleReplyQuote: ignoreAction,
      onVotePoll: ignoreAction,
      ...actions
    },
    quotes: {
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      repliesByFloor: new Map(),
      ...quotes
    },
    pollSelections: {}
  };
}

function VirtualizedReplyRows({
  contentVisible,
  props
}: {
  contentVisible?: (row: CompiledForumContentRow) => boolean;
  props: ReplyProps;
}) {
  const items = buildVirtualizedReplyItems({
    ...props.quotes,
    replies: [props.row.reply],
    source: props.display.source,
    topicId: props.display.topicId
  }).filter((item) => item.type !== 'replyContent' || !contentVisible || contentVisible(item.content));
  return (
    <>
      {items.map((item) => (
        <ReplyItem {...props} key={item.key} row={item} />
      ))}
    </>
  );
}

function replyWith(overrides: Partial<Reply> = {}): Reply {
  return { ...exampleReply(), ...overrides };
}

export {
  readerData,
  theme,
  styles,
  buildVirtualizedReplyItems,
  deniedDecision,
  allowReplyTargetActions,
  replyProps,
  replyWith,
  VirtualizedReplyRows
};
