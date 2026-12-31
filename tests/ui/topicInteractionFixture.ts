import { queryOptions } from '@tanstack/react-query';
import type { DiscourseInteractionConfig } from '@/domain/forum/discourseInteractions';
import type { ReplyOrder, Topic } from '@/domain/forum/models';
import type { PreparedTopicDetail } from '@/domain/forum/topicContentSplit';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import type { TopicContentProps } from '@/features/topic/components/TopicContentList';
import { queryPlan } from '../helpers/readPlans';

export const testLinuxDoInteractionConfig: DiscourseInteractionConfig = {
  reactionsEnabled: true,
  enabledReactions: ['heart', 'laughing', 'bili_057'],
  reactionForLike: 'heart',
  boostsEnabled: true,
  maxBoostsPerPost: 50
};
function unexpectedAction(): never {
  throw new Error('Unexpected action in a read-only topic fixture');
}

export function testReplyView(topic: Topic, read: Pick<ReadGateway, 'getReadPlans'>, order: ReplyOrder) {
  const access = read.getReadPlans(topic.source, 'topic', 'replies');
  const detailKey = forumQueryKeys.topic(access.topic, topic.id, topic.isPrivateMessage);
  return { access, detailKey, repliesKey: forumQueryKeys.replies(detailKey, order, access.replies.cacheScope) };
}

export function inactiveTopicRead(topic: PreparedTopicDetail): TopicContentProps['read'] {
  return {
    topicDetail: topic,
    topicError: null,
    topicBusy: false,
    topicFavorite: false,
    topicQueryKey: forumQueryKeys.topic(queryPlan(topic.source, 'topic'), topic.id),
    topicReplies: topic.replies,
    wholeTopicRevision: 0,
    readingRuntime: undefined,
    readingEntry: {
      ownsPosition: () => false,
      ready: true,
      canShowTopic: true,
      canResolveTarget: true,
      command: undefined,
      targetReplyKey: undefined,
      anchor: undefined,
      location: undefined,
      onViewportConfirmed: () => undefined,
      failed: () => undefined
    },
    hasNewReplies: false,
    unreadReplyCount: 0,
    newReplyFloorStart: undefined,
    continueReplySearch: undefined,
    replyFloorMenuQuery: undefined,
    loadedQuotedReplies: {},
    expandedQuotes: {},
    loadingQuotedFloors: {},
    authorOnlyQuotedReferences: undefined,
    loadingPreviousReplies: false,
    loadingMoreReplies: false,
    repliesLoading: false,
    repliesError: null,
    replyStartError: null,
    replyEndError: null,
    replyRowsPartial: false,
    replyPreviousCursor: undefined,
    replyNextCursor: undefined,
    verifyOpening: undefined,
    cancelReplyLocation: () => undefined,
    showVisibleQuoteAuthors: () => true,
    loadPreviousReplies: unexpectedAction,
    loadMoreReplies: unexpectedAction,
    requestReplyLocation: unexpectedAction,
    openTopic: unexpectedAction,
    refreshTopicReplies: unexpectedAction,
    refreshWholeTopic: unexpectedAction,
    refreshFromMenu: unexpectedAction,
    retryReplies: unexpectedAction,
    toggleReplyQuote: unexpectedAction,
    toggleTopicBodyQuote: unexpectedAction
  };
}

export function inactiveTopicActions(
  stardustPayments: TopicActionsController['stardustPayments'],
  decisionFor: TopicActionsController['decisionFor']
): TopicActionsController {
  return {
    actionBusy: false,
    replyImageUploading: false,
    replyUploadProgress: undefined,
    replyUploadUncertain: false,
    onReplyMediaInserted: () => undefined,
    uploadReplyVideoMarkup: unexpectedAction,
    pickReplyFiles: unexpectedAction,
    yaohuoEditor: { onLoadYaohuoEmoji: async () => [], onLoadYaohuoMentions: async () => [] },
    cancelReplyUpload: unexpectedAction,
    decisionFor,
    bookmarkOnDiscourseSite: unexpectedAction,
    collectOnNodeSeekSite: unexpectedAction,
    deleteReply: unexpectedAction,
    editReply: unexpectedAction,
    favoriteOnYaohuoSite: unexpectedAction,
    interactOnNodeSeek: unexpectedAction,
    linuxDoEditor: {
      onLoadLinuxDoPollCapabilities: unexpectedAction,
      onLoadLinuxDoTemplates: unexpectedAction,
      onResolveLinuxDoUpload: unexpectedAction,
      onUseLinuxDoTemplate: unexpectedAction
    },
    loadNodeSeekStardustStatus: unexpectedAction,
    loadNodeSeekStardustPaymentPage: unexpectedAction,
    lockNodeSeekPoll: unexpectedAction,
    payNodeSeekStardust: unexpectedAction,
    stardustPayments,
    stardustPayer: 'nodeseek:fixture',
    stardustReadScope: null,
    submitReply: unexpectedAction,
    uploadReplyImageMarkup: unexpectedAction,
    policySubmissions: {},
    setPolicyAcceptance: unexpectedAction,
    votePoll: unexpectedAction,
    boostComposer: null,
    openBoostComposer: unexpectedAction,
    closeBoostComposer: unexpectedAction,
    changeBoostContent: unexpectedAction,
    submitBoost: unexpectedAction,
    deleteBoost: unexpectedAction,
    reactToPost: unexpectedAction,
    recheckLinuxDoPost: unexpectedAction,
    verifyLinuxDoInteractionConfig: () => true,
    linuxDoInteractionConfigQuery: queryOptions({
      queryKey: forumQueryKeys.interactionConfig(0),
      queryFn: async () => testLinuxDoInteractionConfig,
      staleTime: Infinity
    })
  };
}

export function testPostInteractionReads(): Pick<
  ReadGateway,
  'getLinuxDoInteractionConfig' | 'getEmojiUrls' | 'getReply' | 'getTopic' | 'getTopicExtras' | 'getReplies'
> {
  return {
    getLinuxDoInteractionConfig: async () => testLinuxDoInteractionConfig,
    getEmojiUrls: async () => ({
      heart: 'https://linux.do/heart.png',
      laughing: 'https://linux.do/laughing.png',
      bili_057: 'https://linux.do/bili.png'
    }),
    getReply: async () => {
      throw new Error('Unexpected interaction reconciliation');
    },
    getTopic: async () => {
      throw new Error('Unexpected topic reconciliation');
    },
    getTopicExtras: async () => {
      throw new Error('Unexpected topic extras reconciliation');
    },
    getReplies: async () => {
      throw new Error('Unexpected replies reconciliation');
    }
  };
}
