import { queryOptions } from '@tanstack/react-query';
import type { DiscourseInteractionConfig } from '@/domain/forum/discourseInteractions';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';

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
  'getLinuxDoInteractionConfig' | 'getEmojiUrls' | 'getReply' | 'getTopic' | 'getReplies'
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
    getReplies: async () => {
      throw new Error('Unexpected replies reconciliation');
    }
  };
}
