import {
  createDiscoursePolicyOperation,
  policyRequestBusy,
  type PolicyOperationSnapshot
} from '@/domain/forum/discoursePolicyOperation';
import {
  readDiscoursePolicyWriteBlock,
  recordDiscoursePolicyReceipt,
  selectDiscoursePolicyWriteBlock,
  useDiscoursePolicyState
} from '@/platform/query/discoursePolicyCache';
import { resolveLinuxDoUpload as fetchLinuxDoUploadUrl } from '@/sources/linuxdo/uploadUrls';
import {
  loadLinuxDoUploadRules,
  prepareLinuxDoUploadImage,
  loadYaohuoEmoji,
  loadYaohuoMentions,
  MAX_YAOHUO_VIDEO_UPLOAD_BYTES,
  YAOHUO_FILE_REPLY_PATH,
  YAOHUO_REPLY_FILE_LIMIT,
  normalizeYaohuoVideoAsset,
  uploadYaohuoReplyImage,
  uploadYaohuoVideo,
  type YaohuoReplyFile
} from '@/sources/composerGateway';
import { validateUploadArtifact } from '@/platform/media/boundedUploadImage';
import { isConfirmedUploadRejection, uploadOutcomeIsUnknown } from '@/platform/network/uploadOutcome';
import { confirmUploadRetry, confirmVideoCompatibility } from '@/ui/composer/UploadFeedback';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import { createStardustPayments } from './stardustPayments';
import { nodeSeekInteractionCheckKey, nodeSeekInteractionChecks } from './nodeSeekInteractionChecks';
import {
  queryOptions,
  focusManager,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey
} from '@tanstack/react-query';
import {
  buildNodeSeekCollectionRequest,
  buildNodeSeekEditReplyRequest,
  buildNodeSeekInteractionRequest,
  buildNodeSeekPollLockRequest,
  buildNodeSeekPollCreateRequest,
  buildNodeSeekReplyRequest,
  buildNodeSeekStardustPrepareRequest,
  buildNodeSeekStardustSendRequest,
  buildNodeSeekVoteRequest,
  type NodeSeekActionRequest
} from '@/sources/nodeseek/actionRequest';
import {
  buildYaohuoDeleteFavoriteRequest,
  buildYaohuoDeleteReplyRequest,
  buildYaohuoFavoriteRequest,
  buildYaohuoReplyRequest,
  buildYaohuoVoteRequest,
  extractYaohuoSid,
  yaohuoReplyDeleteIdentity,
  type YaohuoActionRequest
} from '@/sources/yaohuo/actionRequest';
import {
  buildDiscourseActionRequest,
  discourseActionResponseMessage,
  discourseImageUrlFromUploadResponse,
  type DiscourseAction
} from '@/sources/discourse/actionRequest';
import {
  discourseReplyChangeReceipt,
  discourseReplyReceipt,
  nodeSeekReplyReceipt,
  type ReplyWriteReceipt
} from '@/sources/replyReceipt';
import { loadLinuxDoReplyEditSource, runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import {
  cachedLinuxDoCategoryMinPostLength,
  linuxDoEditedReplyFromAction,
  readLinuxDoReplyEditTarget,
  readLinuxDoReplyTarget
} from '@/sources/linuxdo/reader';
import {
  fetchNodeSeekVoteInfo,
  isConfirmedNodeSeekAction,
  nodeSeekInteractionReceipt,
  runNodeSeekAction
} from '@/sources/nodeseek/actionClient';
import { runYaohuoAction } from '@/sources/yaohuo/actionClient';
import { yaohuoFileBytePolicy } from '@/domain/forum/topicComposer';
import {
  assertReplyAttachmentFiles,
  reclaimOrphanedReplyFiles,
  removeReplyAttachmentFiles,
  stageReplyAttachmentFile
} from '../replyAttachmentFiles';
import {
  applyBookmarkToTopic,
  applyInteractionToReplies,
  applyInteractionToTopic,
  applyNodeSeekCollectionToTopic,
  nodeSeekInteractionFields,
  applyPollVoteToReplies,
  applyPollVoteToTopic,
  discourseBookmarkIdFromActionResult,
  topicActionStateKey,
  type InteractionType
} from '@/domain/forum/topicActionState';
import type { Reply, Source, Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import {
  discourseBoostStats,
  discourseReactionPreview,
  type DiscourseInteractionPatch
} from '@/domain/forum/discourseInteractions';
import {
  discourseLikeReceipt,
  discoursePolls,
  discoursePostFields,
  discourseVoteReceipt
} from '@/sources/discourse/model';
import { isRecord } from '@/domain/forum/html';
import { linuxDoBoostFromData } from '@/sources/linuxdo/boosts';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { setLinuxDoPolicyAcceptance } from '@/sources/linuxdo/policy';
import type { ReplyEditSnapshot, ReplyEditTarget, ReplyRefreshCommand, ReplyRefreshTarget } from '../model/types';
import { topicKey } from '@/domain/reader/readerData';
import {
  isDefinitiveHttpRejection,
  RequestCanceledError,
  rejectUnauthorizedResponse,
  withFetchGuard,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState,
  type UploadProgressEvent
} from '@/platform/network/request';
import type { ReadGateway } from '@/sources/readGateway';
import { errorMessage, isCanceledRequest } from '@/platform/network/errors';
import { canToggleDiscourseLike } from '@/sources/discourse/permissions';
import { isDiscourseSource, isSessionSource, sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import {
  MAX_REPLY_IMAGE_UPLOAD_BYTES,
  normalizeReplyImageAsset,
  replyImageMarkupForSource
} from '@/sources/imageUpload';
import { withPickedAttachmentCopies } from '@/platform/media/pickedAttachmentCopies';
import {
  isNodeImageApiKeyExpiredError,
  NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE,
  uploadNodeSeekReplyImageWithApiKey
} from '@/sources/nodeimage/upload';
import { currentNodeImageApiKeyGeneration } from '@/sources/nodeimage/credentials';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { yaohuoOriginalFloorUrl } from '@/domain/forum/links';
import { nodeSeekUserIdForSession, siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  diagnosticRef,
  normalizeDiagnosticReason,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import type { TopicSessionController } from '../useTopicSessionController';
import type {
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  NodeSeekStardustReceive,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { firstNodeSeekStardustIssue } from '@/domain/forum/structuredComposer';
import {
  materializePendingNodeSeekPolls,
  PendingNodeSeekPollError,
  type PendingNodeSeekPollCreation
} from '@/sources/nodeseek/pendingPolls';
import {
  fetchNodeSeekStardustPaymentPage,
  fetchNodeSeekStardustStatus,
  nodeSeekStardustReceiverName
} from '@/sources/nodeseek/stardust';
import { fetchLinuxDoTemplates, recordLinuxDoTemplateUse } from '@/sources/linuxdo/templates';
import { fetchLinuxDoPollCapabilities } from '@/sources/linuxdo/pollCapabilities';
import {
  forumMutationKeys,
  forumQueryKeys,
  forumReplyWindowKeys,
  forumWriteReceiptKeys,
  linuxDoPollCapabilitiesQuery,
  linuxDoPrivateConversationTarget,
  useUploadReceiptLock,
  useWriteReceiptData
} from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import {
  canSubmitReplyToTopic,
  canVotePollOnTopic,
  currentTopicActionTopic,
  canEditNodeSeekReply,
  applyEditedReplyContent,
  isNodeSeekActionTopic,
  isYaohuoActionTopic,
  matchesReplyRefreshTarget,
  removeRepliesForRefresh,
  replaceConfirmedReplyBody,
  topicEditReplyActionKey,
  topicPollVoteActionKey,
  topicReplyActionKey,
  updateConfirmedReplyCaches,
  yaohuoFavoriteActionKey
} from './actionHelpers';
import { WritableSessionBlockedError, type WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { rememberYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { YAOHUO_BASE_URL } from '@/sources/yaohuo/protocol';
import { LINUXDO_BASE_URL } from '@/sources/linuxdo/protocol';
import { replyKey } from '@/domain/forum/feed';
import {
  decideTopicAction,
  topicActionDecisionMessage,
  type TopicActionDecisionFor,
  type TopicActionDecisionRequest
} from './topicActionDecision';

type ReplyCache = InfiniteData<{ items: Reply[]; [key: string]: unknown }, unknown>;

type MutationCompletion = {
  applyResult?: (variables: MutationVariables) => void | Promise<void>;
  afterSuccess?: (variables: MutationVariables) => Promise<boolean>;
  successMessage?: string | ((refreshed: boolean | undefined) => string);
};

type ActionCacheKeys = {
  detailKey: QueryKey;
  replyKeys: readonly QueryKey[];
  repliesKey: QueryKey;
  repliesReadPlanScope: string;
  quotedReplyKey?: QueryKey;
};

type MutationVariables = ActionCacheKeys & {
  actionKey: string;
  busy: boolean;
  decision: TopicActionDecisionRequest;
  ticket: WritableSessionTicket;
  source: Source;
  task: (ticket: WritableSessionTicket) => Promise<MutationCompletion>;
  topicId: string;
  trace: DiagnosticTrace;
  isCurrent?: () => boolean;
  editTarget?: ReplyEditTarget;
  applyOptimistic?: (keys: ActionCacheKeys) => void | (() => void);
};

type MutationInput = Omit<MutationVariables, keyof ActionCacheKeys | 'ticket' | 'source' | 'topicId'>;

type ReplyMediaUpload = {
  controller: AbortController;
  phase: 'preparing' | 'picking' | 'uploading';
};

const STALE_REPLY_EDIT_MESSAGE = '回复内容或编辑权限已变化。草稿已保留，请复制需要的内容后重新打开编辑。';

class HandledMutationError extends Error {
  constructor(
    message: string,
    readonly outcome: 'blocked' | 'canceled' | 'failure' | 'stale',
    readonly reason: ReturnType<typeof normalizeDiagnosticReason>,
    readonly serverConfirmed = false,
    readonly serverRejected = false
  ) {
    super(message);
  }
}

function canceledRequest(error: unknown) {
  return isCanceledRequest(error) || (error instanceof Error && error.name === 'AbortError');
}

function mutationFailure(error: unknown, outcome: HandledMutationError['outcome'] = 'failure') {
  if (error instanceof HandledMutationError) return error;
  if (canceledRequest(error)) return new HandledMutationError(errorMessage(error), 'canceled', 'canceled');
  return new HandledMutationError(errorMessage(error), outcome, normalizeDiagnosticReason(error));
}

type ReplyDelivery = { dispatchState: RequestDispatchState; status?: number };

function observeReplyDelivery(fetcher: Fetcher, delivery?: ReplyDelivery, method?: string): Fetcher {
  if (!delivery) return fetcher;
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (init?.method && (method ? init.method === method : init.method !== 'GET')) delivery.status = response.status;
    return response;
  };
}

function replyDeliveryIsUnconfirmed(delivery: ReplyDelivery, error: unknown) {
  if (!delivery.dispatchState.mayHaveSent || isRawUnauthorized(error)) return false;
  if (error instanceof HandledMutationError && (error.serverConfirmed || error.serverRejected)) return false;
  return !isDefinitiveHttpRejection(delivery.status);
}

type NodeSeekRequestOptions = {
  beforeSend?: () => void;
  dispatchState?: RequestDispatchState;
  notifyFailure?: boolean;
  pollCreation?: PendingNodeSeekPollCreation;
  replyDelivery?: ReplyDelivery;
};

type LinuxDoRequestOptions = {
  interactionReceipt?: { key: string; accepts: (body: unknown, status?: number) => boolean };
  beforeSend?: () => void;
  dispatchState?: RequestDispatchState;
  replyDelivery?: ReplyDelivery;
  replyChangeTopicId?: string;
  replyTopic?: Topic;
  editedReply?: ReplyEditTarget;
  signal?: AbortSignal;
  onUploadProgress?: (event: UploadProgressEvent) => void;
};

function assertReplyChangeReceipt(receipt: ReplyWriteReceipt) {
  if (receipt.kind === 'rejected')
    throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
  if (receipt.kind !== 'confirmed') throw new HandledMutationError(receipt.message, 'failure', 'unconfirmed');
}

async function runReplyChange({
  queryClient,
  ticket,
  actionKey,
  isCurrent,
  canRetry = isCurrent,
  notify,
  send
}: {
  queryClient: QueryClient;
  ticket: WritableSessionTicket;
  actionKey: string;
  isCurrent: () => boolean;
  canRetry?: () => boolean;
  notify: (message: string) => void;
  send: (delivery: ReplyDelivery, assertCurrent: () => void) => Promise<unknown>;
}) {
  const { source, identityKey, sessionEpoch } = ticket;
  const receiptKey = forumWriteReceiptKeys.replyChange(source, { identityKey, sessionEpoch, actionKey });
  const awaitingReceipt = queryClient.getQueryData(receiptKey) === 'unconfirmed';
  const assertCurrent = () => {
    if (!isCurrent() || (awaitingReceipt && !canRetry()))
      throw new HandledMutationError('回复操作已取消', 'canceled', 'canceled');
  };
  assertCurrent();
  if (awaitingReceipt) {
    const retry = await new Promise<boolean>((resolve) =>
      confirmTopicAction(
        '上次回复操作结果未知',
        '请先刷新原帖核对。确认仍需提交时再继续。',
        '核对后重试',
        () => resolve(true),
        () => resolve(false)
      )
    );
    if (!retry) throw new HandledMutationError('已取消重试', 'canceled', 'canceled');
    assertCurrent();
  }
  const delivery: ReplyDelivery = { dispatchState: { mayHaveSent: false } };
  try {
    await send(delivery, assertCurrent);
    queryClient.removeQueries({ queryKey: receiptKey, exact: true });
  } catch (error) {
    if (replyDeliveryIsUnconfirmed(delivery, error)) {
      queryClient.setQueryData(receiptKey, 'unconfirmed');
      const message = '回复操作结果未知，请刷新原帖核对。';
      if (isCurrent()) notify(message);
      if (isLinuxDoCloudflareError(error)) throw error;
      throw new HandledMutationError(message, 'failure', 'unconfirmed');
    }
    if (isCurrent() && error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
    throw error;
  }
}

function confirmTopicAction(
  title: string,
  message: string,
  confirmLabel: string,
  submit: () => void,
  onCancel?: () => void
) {
  let phase: 'pending' | 'consumed' = 'pending';
  const cancel = () => {
    if (phase === 'consumed') return;
    phase = 'consumed';
    onCancel?.();
  };
  Alert.alert(
    title,
    message,
    [
      {
        text: '取消',
        style: 'cancel',
        onPress: cancel
      },
      {
        text: confirmLabel,
        style: 'destructive',
        onPress: () => {
          if (phase === 'consumed') return;
          phase = 'consumed';
          submit();
        }
      }
    ],
    {
      cancelable: true,
      onDismiss: cancel
    }
  );
}

function confirmNodeSeekPollReplacement(poll: PendingNodeSeekPoll) {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      '投票内容已修改',
      `“${poll.title}”已经分配过远端投票。NodeSeek 不支持修改远端投票；继续会创建一个新投票，旧投票会保留。`,
      [
        { text: '取消', style: 'cancel', onPress: () => resolve(false) },
        { text: '创建新投票', onPress: () => resolve(true) }
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

function confirmNodeSeekStardustPayment(receive: NodeSeekStardustReceive, receiverName: string) {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      '确认 Stardust 付款？',
      `收款人 ${receiverName} (#${receive.receiverMemberId})\n金额 ${receive.amount} Stardust\n\n付款提交后不可退回。`,
      [
        { text: '取消', style: 'cancel', onPress: () => resolve(false) },
        { text: '确认付款', style: 'destructive', onPress: () => resolve(true) }
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

function isRawUnauthorized(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { reason?: unknown }).reason === 'http-401');
}

function isLoginRequiredError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { loginRequired?: unknown }).loginRequired);
}

function topicDeleteReplyActionKey(topic: Topic, target: ReplyRefreshTarget) {
  if (topic.source === 'yaohuo' && target.kind === 'comment-id')
    return 'delete-reply:yaohuo:' + topic.id + ':reply-id:' + target.commentId;
  if (target.kind === 'comment-id') return `delete-reply:${topicKey(topic)}:comment-id:${target.commentId}`;
  try {
    const { topicId, replyId } = yaohuoReplyDeleteIdentity(target.deletePath, topic.id);
    return `delete-reply:yaohuo:${topicId}:reply-id:${replyId}`;
  } catch {
    // Request validation reports malformed links through the mutation's normal error path.
    return `delete-reply:${topicKey(topic)}:delete-path:${target.deletePath}`;
  }
}

function updateReplyCache(
  queryClient: ReturnType<typeof useQueryClient>,
  queryKey: QueryKey,
  update: (replies: Reply[]) => Reply[]
) {
  queryClient.setQueryData<ReplyCache>(queryKey, (current) =>
    current
      ? {
          ...current,
          pages: current.pages.map((page) => ({ ...page, items: update(page.items) }))
        }
      : current
  );
}

function toggleBookmarkOptimistically(
  queryClient: ReturnType<typeof useQueryClient>,
  detailKey: QueryKey,
  bookmarked: boolean,
  detail: TopicDetail
) {
  updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : detail.bookmarkId);
  return () => updateBookmarkCache(queryClient, detailKey, bookmarked, detail.bookmarkId);
}

function updateBookmarkCache(
  queryClient: ReturnType<typeof useQueryClient>,
  queryKey: QueryKey,
  active: boolean,
  bookmarkId?: number
) {
  queryClient.setQueryData<TopicDetail>(
    queryKey,
    (current) => applyBookmarkToTopic(current || null, { bookmarked: active, bookmarkId }) || current
  );
}

function replyCursorFor(cache: ReplyCache | undefined, target: ReplyRefreshTarget) {
  const page = cache?.pages.find((candidate) =>
    candidate.items.some((reply) => matchesReplyRefreshTarget(reply, target))
  );
  const pageNumber = Number(page?.currentPage ?? page?.requestedPage);
  const offset = page?.currentOffset ?? page?.requestedOffset ?? null;
  return Number.isSafeInteger(pageNumber) &&
    pageNumber > 0 &&
    (offset === null || (Number.isSafeInteger(offset) && Number(offset) >= 0))
    ? { kind: 'cursor' as const, page: pageNumber, offset: offset === null ? null : Number(offset) }
    : null;
}

function sameReplyEditSnapshot(left: ReplyEditSnapshot, right: ReplyEditSnapshot) {
  return (
    left.floor === right.floor &&
    left.author === right.author &&
    left.authorId === right.authorId &&
    left.authorUrl === right.authorUrl &&
    left.contentHtml === right.contentHtml &&
    left.createdAt === right.createdAt
  );
}

function replyEditTargetIsCurrent(
  target: Omit<ReplyEditTarget, 'contentMarkdown'> & { contentMarkdown: string | undefined },
  ticket: WritableSessionTicket,
  source: Source,
  topicId: string,
  cachedReplies: ReplyCache | undefined
) {
  if (
    target.topicId !== topicId ||
    target.ticket.source !== source ||
    target.ticket.source !== ticket.source ||
    target.ticket.identityKey !== ticket.identityKey ||
    target.ticket.sessionEpoch !== ticket.sessionEpoch
  ) {
    return false;
  }
  let matchingReply: Reply | undefined;
  for (const page of cachedReplies?.pages || []) {
    for (const reply of page.items) {
      if (reply.commentId !== target.commentId) continue;
      if (
        !(source === 'nodeseek'
          ? canEditNodeSeekReply(reply, ticket.identityKey.slice('nodeseek:'.length))
          : reply.canEdit === true) ||
        reply.replyLocationConflict === 'identity' ||
        (reply.contentMarkdown !== target.contentMarkdown && !(target.cachedReply && !reply.contentMarkdown)) ||
        (target.cachedReply && !sameReplyEditSnapshot(reply, target.cachedReply)) ||
        (matchingReply && !sameReplyEditSnapshot(reply, matchingReply))
      )
        return false;
      matchingReply = reply;
    }
  }
  return Boolean(matchingReply);
}

type TopicActionsRuntime = {
  active: boolean;
  openOriginalPage?: (url: string) => void;
  isRouteFocused?: () => boolean;
  sessionEpochs: ForumSessionEpochs;
  linuxDoUserAgent: () => string;
  showLinuxDoVerification: (message?: string, request?: LinuxDoVerificationRequest) => void;
  ensureNodeImageApiKey: () => Promise<string | null>;
  ensureWritableSession: (source: SessionSite) => Promise<WritableSessionTicket>;
  fetcher: Fetcher;
  isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  getNodeSeekUserAgent: () => string;
  notify: (message: string) => void;
  onSessionExpired: (source: SessionSite, requestSessionEpoch: number) => void;
  requestAccountRecheck: RequestAccountRecheck;
  readGateway: Pick<
    ReadGateway,
    'getReadPlan' | 'getTopic' | 'getReplies' | 'getReply' | 'getLinuxDoInteractionConfig' | 'getEmojiUrls'
  >;
  replyWindowOwner?: string;
  refreshTopicReplies: (command?: ReplyRefreshCommand, trace?: DiagnosticTrace) => Promise<unknown>;
  refreshWholeTopic: () => Promise<unknown>;
  siteSessionViewModels: SiteSessionViewModels;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  topicSession: TopicSessionController;
};
type TopicActionExecutor = (topic: TopicDetail, variables: MutationInput) => Promise<boolean>;
type TopicActionRequests = {
  runNodeSeekRequest(
    request: NodeSeekActionRequest,
    trace: DiagnosticTrace,
    ticket: WritableSessionTicket,
    options?: NodeSeekRequestOptions
  ): Promise<unknown>;
  runLinuxDoRequest(
    request: DiscourseAction,
    trace: DiagnosticTrace,
    ticket: WritableSessionTicket,
    options?: LinuxDoRequestOptions
  ): Promise<unknown>;
  runYaohuoRequest(
    request: (cookieHeader: string) => YaohuoActionRequest,
    trace: DiagnosticTrace,
    ticket: WritableSessionTicket,
    replyDelivery?: ReplyDelivery,
    beforeSend?: () => void
  ): Promise<unknown>;
};
type PollResultApplication = {
  actionTopic: TopicDetail;
  confirmedPoll?: TopicPoll;
  optionIds: string[];
  poll: TopicPoll;
};
type NodeSeekPollWriteReceipt = 'sending' | 'awaiting-read';
type TopicPollActionsInput = Pick<TopicActionsRuntime, 'topicDetail' | 'getNodeSeekUserAgent' | 'notify'> &
  TopicActionRequests & {
    setUnknownAction(actionKey: string, unknown: boolean): void;
    selectedTopic: TopicSessionController['state']['selectedTopic'];
    executeMutation: TopicActionExecutor;
    decisionFor: TopicActionDecisionFor;
    captureConfirmation(): () => boolean;
    assertWritableTicket(ticket: WritableSessionTicket, serverConfirmed?: boolean): void;
    authenticatedFetcher: Fetcher;
    applyPollResult(input: PollResultApplication): void;
  };
type TopicReplyActionsInput = Pick<
  TopicActionsRuntime,
  | 'active'
  | 'openOriginalPage'
  | 'linuxDoUserAgent'
  | 'requestAccountRecheck'
  | 'showLinuxDoVerification'
  | 'sessionEpochs'
  | 'ensureWritableSession'
  | 'isWritableSessionTicketCurrent'
  | 'notify'
  | 'siteSessionViewModels'
  | 'topicDetail'
  | 'topicReplies'
  | 'topicSession'
> &
  TopicActionRequests & {
    authenticatedFetcher: Fetcher;
    executeMutation: TopicActionExecutor;
    decisionFor: TopicActionDecisionFor;
    captureConfirmation(): () => boolean;
    getReplyComposerIntent(): TopicSessionController['state']['replyComposerIntent'];
    assertReplyNotEnded(): void;
    cacheKeys(topic: Topic, ticket?: WritableSessionTicket): ActionCacheKeys;
    queryClient: ReturnType<typeof useQueryClient>;
    refreshRepliesAfterWrite(
      topic: TopicDetail,
      trace: DiagnosticTrace,
      command: ReplyRefreshCommand
    ): Promise<boolean>;
    materializeNodeSeekPolls(input: {
      content: string;
      polls: PendingNodeSeekPoll[];
      ticket: WritableSessionTicket;
      trace: DiagnosticTrace;
      confirmReplacement(poll: PendingNodeSeekPoll): Promise<boolean>;
      beforeSend(): void;
    }): Promise<string>;
  };

function useTopicPollActions({
  topicDetail,
  selectedTopic,
  setUnknownAction,
  getNodeSeekUserAgent,
  notify,
  executeMutation,
  captureConfirmation,
  decisionFor,
  assertWritableTicket,
  authenticatedFetcher,
  applyPollResult,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest
}: TopicPollActionsInput) {
  const queryClient = useQueryClient();
  const writeNodeSeekPoll = useCallback(
    async ({
      kind,
      poll,
      request,
      ticket,
      trace,
      isCurrent
    }: {
      kind: 'vote' | 'lock';
      poll: TopicPoll;
      request: NodeSeekActionRequest;
      ticket: WritableSessionTicket;
      trace: DiagnosticTrace;
      isCurrent?: () => boolean;
    }) => {
      const pollId = poll.id;
      if (!pollId) throw new HandledMutationError('投票 id 不正确', 'blocked', 'not_ready');
      const receiptKey = forumWriteReceiptKeys.nodeSeekPoll({
        identityKey: ticket.identityKey,
        sessionEpoch: ticket.sessionEpoch,
        pollId,
        kind
      });
      const receipt = queryClient.getQueryData<NodeSeekPollWriteReceipt>(receiptKey);
      if (receipt === 'sending') {
        const message = '上次投票操作仍在发送，请等待结果';
        notify(message);
        throw new HandledMutationError(message, 'blocked', 'busy');
      }
      let confirmedWrite = false;
      if (!receipt) {
        queryClient.setQueryData<NodeSeekPollWriteReceipt>(receiptKey, 'sending');
        const awaitRead = () =>
          queryClient.setQueryData<NodeSeekPollWriteReceipt>(receiptKey, (current) =>
            current === 'sending' ? 'awaiting-read' : current
          );
        const dispatchState: RequestDispatchState = { mayHaveSent: false };
        try {
          const result = await runNodeSeekRequest(request, trace, ticket, {
            beforeSend: () => {
              if (isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
            },
            dispatchState,
            notifyFailure: false
          });
          confirmedWrite = isConfirmedNodeSeekAction(result);
        } catch (error) {
          if (error instanceof HandledMutationError && error.serverConfirmed) {
            awaitRead();
            throw error;
          }
          if (
            !dispatchState.mayHaveSent ||
            isRawUnauthorized(error) ||
            (error instanceof HandledMutationError && error.serverRejected)
          ) {
            queryClient.removeQueries({ queryKey: receiptKey, exact: true });
            if (error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
            throw error;
          }
        }
        awaitRead();
      }
      try {
        assertWritableTicket(ticket, confirmedWrite);
        const confirmedPoll = await fetchNodeSeekVoteInfo({
          pollId,
          fetcher: withDiagnosticFetcher(trace, authenticatedFetcher),
          userAgent: getNodeSeekUserAgent()
        });
        assertWritableTicket(ticket, confirmedWrite);
        if (kind === 'lock' ? confirmedPoll.closed : confirmedPoll.voted) {
          queryClient.removeQueries({ queryKey: receiptKey, exact: true });
          return { confirmedPoll, refreshFailed: false };
        }
      } catch (error) {
        if (error instanceof HandledMutationError && error.reason === 'stale') throw error;
        if (isRawUnauthorized(error) && (!confirmedWrite || kind === 'vote')) throw error;
      }
      if (confirmedWrite) {
        hintDiagnosticOutcome(trace, 'partial', { source: 'nodeseek', reason: 'refresh_failed' });
        return { confirmedPoll: kind === 'lock' ? { ...poll, closed: true } : undefined, refreshFailed: true };
      }
      const message =
        kind === 'lock'
          ? '投票锁定结果未知，请刷新原站确认，切勿重复提交。'
          : '投票结果未知，请刷新原站确认，切勿重复提交。';
      notify(message);
      throw new HandledMutationError(message, 'failure', 'unconfirmed');
    },
    [assertWritableTicket, authenticatedFetcher, getNodeSeekUserAgent, notify, queryClient, runNodeSeekRequest]
  );

  const votePoll = useCallback(
    async (poll: TopicPoll, optionIds: string[]) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'vote', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        selectedCount: optionIds.length
      });
      const checking =
        isDiscourseSource(actionTopic?.source) && decisionFor({ action: 'vote', poll }).reason === 'verify';
      if (!canVotePollOnTopic(actionTopic) || (!checking && !optionIds.length)) {
        if (!optionIds.length) notify('请选择投票选项');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const actionKey = topicPollVoteActionKey(topicKey(actionTopic), poll);
      const submit = async (isCurrent?: () => boolean) => {
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: true,
          decision: { action: 'vote', poll, targetPresent: checking || optionIds.length > 0 },
          trace,
          isCurrent,
          task: async (ticket) => {
            const result = await (async () => {
              if (isNodeSeekActionTopic(actionTopic)) {
                return writeNodeSeekPoll({
                  kind: 'vote',
                  poll,
                  request: buildNodeSeekVoteRequest({ optionIds }),
                  trace,
                  ticket,
                  isCurrent
                });
              }
              if (isDiscourseSource(actionTopic.source)) {
                if (!poll.postId || !poll.name) {
                  throw new HandledMutationError('当前投票信息不完整，刷新主题后再试。', 'blocked', 'not_ready');
                }
                const target = { postId: poll.postId, pollName: poll.name };
                if (checking) {
                  const post = await runLinuxDoRequest({ type: 'get-post', postId: target.postId }, trace, ticket);
                  const current =
                    isRecord(post) && String(post.id) === target.postId && String(post.topic_id) === actionTopic.id
                      ? discoursePolls(post)?.find(
                          (item) =>
                            item.name === target.pollName && (!poll.id || poll.id === poll.name || item.id === poll.id)
                        )
                      : undefined;
                  if (!current) throw new Error('原站仍未确认该投票状态');
                  return { confirmedPoll: current, refreshFailed: false };
                }
                let confirmedPoll: TopicPoll | undefined;
                await runLinuxDoRequest({ type: 'vote', ...target, optionIds }, trace, ticket, {
                  interactionReceipt: {
                    key: actionKey,
                    accepts: (receipt) => {
                      confirmedPoll = discourseVoteReceipt(receipt, { ...target, pollId: poll.id, optionIds });
                      return Boolean(confirmedPoll);
                    }
                  }
                });
                return { confirmedPoll, refreshFailed: false };
              }
              await runYaohuoRequest(
                () =>
                  buildYaohuoVoteRequest({
                    topicId: actionTopic.id,
                    classId: actionTopic.categoryId,
                    voteIds: optionIds
                  }),
                trace,
                ticket
              );
              await rememberYaohuoChoice(ticket.identityKey, actionTopic.id, poll, optionIds).catch(() =>
                notify('投票已提交，本机未能保存所选项。')
              );
              return { confirmedPoll: undefined, refreshFailed: false };
            })();
            return {
              applyResult: () => {
                const voteResult = result;
                if (checking) setUnknownAction(actionKey, false);
                applyPollResult({
                  actionTopic: actionTopic as TopicDetail,
                  confirmedPoll: voteResult.confirmedPoll,
                  optionIds,
                  poll
                });
                if (voteResult.refreshFailed) notify('提交成功但结果刷新失败，请手动刷新。');
              },
              successMessage: () => (checking ? '已核对原站投票状态' : result.refreshFailed ? '' : '投票已提交')
            };
          }
        });
      };
      if (!isNodeSeekActionTopic(actionTopic)) {
        await submit();
        return;
      }
      const isCurrent = captureConfirmation();
      confirmTopicAction(
        '确认提交投票？',
        '提交后不可修改。',
        '提交',
        () => void submit(isCurrent),
        () => finishDiagnosticTrace(trace, 'canceled', { source: actionTopic.source, reason: 'canceled' })
      );
    },
    [
      applyPollResult,
      executeMutation,
      captureConfirmation,
      decisionFor,
      notify,
      runLinuxDoRequest,
      runYaohuoRequest,
      selectedTopic,
      setUnknownAction,
      topicDetail,
      writeNodeSeekPoll
    ]
  );
  const lockNodeSeekPoll = useCallback(
    async (poll: TopicPoll) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'manage-poll', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (!isNodeSeekActionTopic(actionTopic) || !poll.id) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const actionDetail = actionTopic as TopicDetail;
      const pollId = poll.id;
      const initialDecision = decisionFor({ action: 'manage-poll', poll });
      if (!initialDecision.allowed) {
        const message = topicActionDecisionMessage(initialDecision);
        if (message) notify(message);
        finishDiagnosticTrace(trace, 'blocked', {
          source: 'nodeseek',
          reason: normalizeDiagnosticReason({ reason: initialDecision.reason })
        });
        return;
      }
      const isCurrent = captureConfirmation();
      const submit = async () => {
        await executeMutation(actionDetail, {
          actionKey: `lock:${topicPollVoteActionKey(topicKey(actionTopic), poll)}`,
          busy: true,
          decision: { action: 'manage-poll', poll },
          trace,
          isCurrent,
          task: async (ticket) => {
            const result = await writeNodeSeekPoll({
              kind: 'lock',
              poll,
              request: buildNodeSeekPollLockRequest({ pollId }),
              trace,
              ticket,
              isCurrent
            });
            return {
              applyResult: () => {
                const lockResult = result;
                applyPollResult({
                  actionTopic: actionDetail,
                  confirmedPoll: lockResult.confirmedPoll,
                  optionIds: [],
                  poll
                });
                if (lockResult.refreshFailed) notify('锁定成功但结果刷新失败，请手动刷新。');
              },
              successMessage: () => (result.refreshFailed ? '' : '投票已锁定')
            };
          }
        });
      };
      confirmTopicAction(
        '锁定投票？',
        '锁定后普通作者无法重新开启，且不能继续投票。',
        '锁定',
        () => void submit(),
        () => finishDiagnosticTrace(trace, 'canceled', { source: 'nodeseek', reason: 'canceled' })
      );
    },
    [
      applyPollResult,
      decisionFor,
      executeMutation,
      captureConfirmation,
      notify,
      selectedTopic,
      topicDetail,
      writeNodeSeekPoll
    ]
  );
  return { votePoll, lockNodeSeekPoll };
}

function canDeleteTopicReply(
  source: Source | undefined,
  reply: Reply | undefined,
  session: SiteSessionViewModels['yaohuo']
) {
  if (source !== 'yaohuo' || !reply?.commentId) return reply?.canDelete === true;
  const userId = session.currentUser?.id;
  return Boolean(
    session.isLoggedIn &&
    userId &&
    (userId === reply.authorId || (reply.deletePath && reply.yaohuoDeleteViewerId === userId))
  );
}

function useTopicReplyActions({
  active,
  openOriginalPage,
  authenticatedFetcher,
  linuxDoUserAgent,
  requestAccountRecheck,
  showLinuxDoVerification,
  sessionEpochs,
  ensureWritableSession,
  isWritableSessionTicketCurrent,
  notify,
  siteSessionViewModels,
  topicDetail,
  topicReplies,
  topicSession,
  executeMutation,
  captureConfirmation,
  decisionFor,
  getReplyComposerIntent,
  assertReplyNotEnded,
  cacheKeys,
  queryClient,
  refreshRepliesAfterWrite,
  materializeNodeSeekPolls,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest
}: TopicReplyActionsInput) {
  const {
    state: { replyComposerIntent, replyContent, replyFace, replyFiles, replyNotifyAuthor, selectedTopic },
    commands: { composer: topicComposer, topic: topicCommands }
  } = topicSession;
  const detail = currentTopicActionTopic(topicDetail, selectedTopic);
  const editOpenScope =
    detail && isSessionSource(detail.source) ? `${topicKey(detail)}:${sessionEpochs[detail.source]}` : '';
  const pendingEditOpen = useRef<{ controller: AbortController; commentId: number } | null>(null);
  useLayoutEffect(
    () => () => {
      pendingEditOpen.current?.controller.abort();
      pendingEditOpen.current = null;
    },
    [active, editOpenScope]
  );
  const detachReplyEdit = topicComposer.detachEdit;
  const openReplyEditor = topicComposer.editReply;
  const editReply = useCallback(
    async (reply: Reply) => {
      if (!active) return;
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (!actionTopic) {
        notify('主题尚未加载');
        return;
      }
      const { commentId, floor, contentMarkdown: cachedMarkdown } = reply;
      if (!commentId) {
        notify('当前回复缺少评论 id，刷新主题后再试。');
        return;
      }
      if (
        !(actionTopic.source === 'nodeseek'
          ? canEditNodeSeekReply(reply, nodeSeekUserIdForSession(siteSessionViewModels.nodeseek))
          : reply.canEdit)
      ) {
        notify('当前回复不能编辑');
        return;
      }
      if (!cachedMarkdown && actionTopic.source !== 'linuxdo') {
        notify('当前回复缺少原文，刷新主题后再试。');
        return;
      }
      if (!isSessionSource(actionTopic.source)) {
        notify('当前来源不支持写操作');
        return;
      }
      if (pendingEditOpen.current?.commentId === commentId) return;
      pendingEditOpen.current?.controller.abort();
      const request = { commentId, controller: new AbortController() };
      pendingEditOpen.current = request;
      const revision = topicComposer.getDraftRevision();
      const ownsFocus = cachedMarkdown ? undefined : captureConfirmation();
      const { author, authorId, authorUrl, contentHtml, createdAt } = reply;
      const cachedReply = cachedMarkdown ? undefined : { author, authorId, authorUrl, contentHtml, createdAt, floor };
      const ownsRequest = () =>
        pendingEditOpen.current === request &&
        !request.controller.signal.aborted &&
        ownsFocus?.() !== false &&
        topicComposer.getDraftRevision() === revision;
      let ticket: WritableSessionTicket | undefined;
      try {
        const checkedTicket = await ensureWritableSession(actionTopic.source);
        ticket = checkedTicket;
        if (!ownsRequest()) return;
        if (!isWritableSessionTicketCurrent(ticket)) {
          throw new WritableSessionBlockedError('登录状态已变化，请重试', 'stale');
        }
        const privateScope = actionTopic.privateMessageScope;
        if (
          privateScope &&
          (privateScope.identityKey !== ticket.identityKey || privateScope.sessionEpoch !== ticket.sessionEpoch)
        )
          throw new WritableSessionBlockedError('私信所属登录会话已变化', 'stale');
        const target = {
          commentId,
          floor,
          topicId: actionTopic.id,
          ticket: checkedTicket,
          ...(actionTopic.source === 'linuxdo'
            ? { isPrivateMessage: actionTopic.isPrivateMessage === true || Boolean(privateScope) }
            : {})
        };
        const currentReplyMatches = (contentMarkdown: string | undefined) =>
          replyEditTargetIsCurrent(
            { ...target, contentMarkdown, cachedReply },
            checkedTicket,
            actionTopic.source,
            actionTopic.id,
            queryClient.getQueryData<ReplyCache>(cacheKeys(actionTopic, checkedTicket).repliesKey)
          );
        let contentMarkdown = cachedMarkdown;
        if (!contentMarkdown) {
          if (!currentReplyMatches(undefined)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
          contentMarkdown = await loadLinuxDoReplyEditSource({
            topicId: actionTopic.id,
            commentId,
            floor,
            signal: request.controller.signal,
            userAgent: linuxDoUserAgent(),
            fetcher: withRequestBeforeSend(authenticatedFetcher, () => {
              if (!ownsRequest() || !isWritableSessionTicketCurrent(checkedTicket))
                throw new WritableSessionBlockedError('编辑读取已失效', 'stale');
              if (!currentReplyMatches(undefined)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
            })
          });
        }
        if (!ownsRequest() || !isWritableSessionTicketCurrent(ticket)) return;
        if (cachedReply && !currentReplyMatches(contentMarkdown)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
        openReplyEditor({ ...target, contentMarkdown, ...(cachedReply ? { cachedReply } : {}) });
      } catch (error) {
        if (!ownsRequest()) return;
        if (ticket?.source === 'linuxdo' && isWritableSessionTicketCurrent(ticket)) {
          if (isLinuxDoCloudflareError(error) && ownsFocus) {
            showLinuxDoVerification(errorMessage(error), { kind: 'website', isCurrent: ownsFocus });
            return;
          }
          if (isLoginRequiredError(error)) {
            showLinuxDoVerification(errorMessage(error));
            return;
          }
          if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error))
            requestAccountRecheck('linuxdo', ticket.sessionEpoch);
        }
        notify(errorMessage(error));
      } finally {
        if (pendingEditOpen.current === request) pendingEditOpen.current = null;
      }
    },
    [
      active,
      authenticatedFetcher,
      cacheKeys,
      captureConfirmation,
      linuxDoUserAgent,
      requestAccountRecheck,
      showLinuxDoVerification,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      notify,
      queryClient,
      selectedTopic,
      openReplyEditor,
      siteSessionViewModels,
      topicComposer,
      topicDetail
    ]
  );
  const submitReply = useCallback(
    async (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const submittedContent = snapshot?.markdown ?? replyContent;
      const submittedDraftRevision = topicComposer.getDraftRevision();
      const submittedNodeSeekPolls = snapshot?.pendingNodeSeekPolls || [];
      const trace = beginDiagnosticTrace('reply', replyComposerIntent.kind === 'edit' ? 'edit' : 'submit', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        contentLength: submittedContent.length
      });
      if (getReplyComposerIntent().kind === 'closed') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const canEditDiscourseReply = Boolean(
        actionTopic && isDiscourseSource(actionTopic.source) && replyComposerIntent.kind === 'edit'
      );
      if (!actionTopic || (!canEditDiscourseReply && !canSubmitReplyToTopic(actionTopic))) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      if (snapshot?.validationIssues.length) {
        notify(snapshot.validationIssues[0]!.message);
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (!submittedContent.trim()) {
        notify('请输入回复内容');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (isNodeSeekActionTopic(actionTopic)) {
        const currentMemberId = String(siteSessionViewModels.nodeseek.currentUser?.id || '').trim();
        const markerIssue = firstNodeSeekStardustIssue(submittedContent, currentMemberId);
        if (markerIssue) {
          notify(markerIssue);
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'permission_denied' });
          return;
        }
      }
      const actionTopicKey = topicKey(actionTopic);
      const ownsConfirmation = captureConfirmation();
      let requiresLiveConfirmation = false;
      const canConfirm = () =>
        ownsConfirmation() &&
        getReplyComposerIntent() === replyComposerIntent &&
        topicComposer.getDraftRevision() === submittedDraftRevision;
      const acceptConfirmation = () => {
        if (!canConfirm()) return false;
        requiresLiveConfirmation = true;
        return true;
      };
      const beforeSend = () => {
        if (requiresLiveConfirmation && !ownsConfirmation())
          throw new HandledMutationError('回复确认已取消', 'canceled', 'canceled');
      };
      const confirmReplacement = async (poll: PendingNodeSeekPoll) =>
        canConfirm() && (await confirmNodeSeekPollReplacement(poll)) && acceptConfirmation();
      const settleReply = async (ticket: WritableSessionTicket) => {
        const complete = () => {
          if (
            !isWritableSessionTicketCurrent(ticket) ||
            topicCommands.getCurrentKey() !== actionTopicKey ||
            getReplyComposerIntent() !== replyComposerIntent
          )
            return false;
          return topicComposer.completeSubmission(settleSubmission ? undefined : submittedDraftRevision);
        };
        if (
          !isWritableSessionTicketCurrent(ticket) ||
          topicCommands.getCurrentKey() !== actionTopicKey ||
          getReplyComposerIntent() !== replyComposerIntent
        )
          return;
        if (settleSubmission) await settleSubmission(complete);
        else complete();
      };
      if (replyComposerIntent.kind === 'edit') {
        const editTarget = replyComposerIntent.target;
        if (!isNodeSeekActionTopic(actionTopic) && !isDiscourseSource(actionTopic.source)) {
          notify('当前来源暂不支持编辑回复');
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
          return;
        }
        const edit = { ...editTarget, contentMarkdown: submittedContent };
        const actionKey = topicEditReplyActionKey(actionTopicKey, editTarget.commentId);
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: true,
          decision: {
            action: 'edit',
            objectAllowed: true,
            targetPresent: Boolean(editTarget.commentId && editTarget.contentMarkdown)
          },
          editTarget,
          trace,
          task: async (ticket) => {
            let sentEditContent = edit.contentMarkdown;
            let confirmedEdit: Reply | null = null;
            const completion: MutationCompletion = {
              applyResult: async ({ detailKey, replyKeys, repliesReadPlanScope, quotedReplyKey, ticket }) => {
                if (confirmedEdit) {
                  const body = confirmedEdit;
                  const replaceBody = (items: Reply[]) =>
                    replaceConfirmedReplyBody(items, edit.commentId, body, edit.contentMarkdown);
                  const windowKeys = forumReplyWindowKeys(queryClient, detailKey, repliesReadPlanScope);
                  const containsEdit = (items: Reply[]) => items.some((reply) => reply.commentId === edit.commentId);
                  const affected = windowKeys.filter((queryKey) =>
                    queryClient.getQueryData<ReplyCache>(queryKey)?.pages.some((page) => containsEdit(page.items))
                  );
                  if (containsEdit(queryClient.getQueryData<TopicDetail>(detailKey)?.replies ?? []))
                    affected.push(detailKey);
                  const quoteKey = body.floor === edit.floor ? quotedReplyKey : undefined;
                  if (quoteKey && queryClient.getQueryData<Reply>(quoteKey)?.commentId === edit.commentId)
                    affected.push(quoteKey);
                  // Older reads can finish after the write. Cancel the affected cached windows before publishing.
                  await Promise.all(affected.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true })));
                  if (!isWritableSessionTicketCurrent(ticket)) return;
                  updateConfirmedReplyCaches(queryClient, windowKeys, replaceBody, quoteKey);
                  queryClient.setQueryData<TopicDetail>(
                    detailKey,
                    (cached) => {
                      if (!cached) return undefined;
                      const replies = replaceBody(cached.replies);
                      return replies === cached.replies ? undefined : { ...cached, replies };
                    },
                    { updatedAt: queryClient.getQueryState(detailKey)?.dataUpdatedAt }
                  );
                  void queryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
                } else {
                  replyKeys.forEach((repliesKey) => {
                    updateReplyCache(queryClient, repliesKey, (replies) =>
                      applyEditedReplyContent(
                        replies,
                        { ...edit, contentMarkdown: sentEditContent },
                        actionTopic.source
                      )
                    );
                    void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' });
                  });
                }
                await settleReply(ticket);
              },
              afterSuccess: async () =>
                confirmedEdit !== null ||
                (await refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                  kind: 'edited',
                  silent: true,
                  target: { kind: 'comment-id', commentId: editTarget.commentId },
                  contentMarkdown: sentEditContent
                })),
              successMessage: '回复已更新'
            };
            await runReplyChange({
              queryClient,
              ticket,
              actionKey,
              notify,
              isCurrent: () =>
                getReplyComposerIntent() === replyComposerIntent &&
                topicComposer.getDraftRevision() === submittedDraftRevision &&
                isWritableSessionTicketCurrent(ticket),
              canRetry: canConfirm,
              send: async (replyDelivery, assertCurrent) => {
                if (isNodeSeekActionTopic(actionTopic)) {
                  sentEditContent = await materializeNodeSeekPolls({
                    content: edit.contentMarkdown,
                    polls: submittedNodeSeekPolls,
                    ticket,
                    trace,
                    confirmReplacement,
                    beforeSend: assertCurrent
                  });
                  const result = await runNodeSeekRequest(
                    buildNodeSeekEditReplyRequest({
                      commentId: edit.commentId,
                      content: sentEditContent,
                      csrfToken: ''
                    }),
                    trace,
                    ticket,
                    { beforeSend: assertCurrent, replyDelivery }
                  );
                  assertReplyChangeReceipt(nodeSeekReplyReceipt(result));
                  return;
                }
                const editRepliesKey = cacheKeys(actionTopic as TopicDetail, ticket).repliesKey;
                const result = await runLinuxDoRequest(
                  {
                    type: 'edit-post',
                    postId: edit.commentId,
                    content: edit.contentMarkdown,
                    originalContent: editTarget.contentMarkdown
                  },
                  trace,
                  ticket,
                  {
                    replyDelivery,
                    replyChangeTopicId: actionTopic.id,
                    replyTopic: actionTopic,
                    editedReply: editTarget,
                    beforeSend: () => {
                      assertCurrent();
                      if (
                        replyEditTargetIsCurrent(
                          editTarget,
                          ticket,
                          actionTopic.source,
                          actionTopic.id,
                          queryClient.getQueryData<ReplyCache>(editRepliesKey)
                        )
                      ) {
                        return;
                      }
                      detachReplyEdit(editTarget);
                      notify(STALE_REPLY_EDIT_MESSAGE);
                      throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied');
                    }
                  }
                );
                confirmedEdit = linuxDoEditedReplyFromAction(result, actionTopic.id, edit.commentId);
              }
            });
            return completion;
          }
        });
        return;
      }
      const floorTarget = replyComposerIntent.kind === 'floor' ? replyComposerIntent.target : null;
      if (isYaohuoActionTopic(actionTopic) && floorTarget && !floorTarget.authorId) {
        notify('当前楼层缺少用户 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      const content = submittedContent;
      const face = replyFace;
      const target = floorTarget;
      const files = isYaohuoActionTopic(actionTopic) && !target ? replyFiles : [];
      const discourseReply = isDiscourseSource(actionTopic.source);
      await executeMutation(actionTopic as TopicDetail, {
        actionKey: topicReplyActionKey(actionTopicKey),
        busy: true,
        decision: { action: 'reply' },
        trace,
        task: async (ticket) => {
          const replyOptions = isYaohuoActionTopic(actionTopic)
            ? [
                target?.floor,
                target?.authorId,
                face,
                files.map(({ name, size, mimeType }) => [name, size, mimeType]),
                !files.length && replyNotifyAuthor === true
              ]
            : isNodeSeekActionTopic(actionTopic)
              ? [target?.floor, target?.author, submittedNodeSeekPolls.map(({ fingerprint }) => fingerprint)]
              : target
                ? [target.floor]
                : undefined;
          const submission = prepareForumReplySubmission(
            queryClient,
            ticket.source,
            {
              identityKey: ticket.identityKey,
              sessionEpoch: ticket.sessionEpoch,
              targetKey: topicReplyTargetKey(actionTopic, null)
            },
            content,
            replyOptions
          );
          if (submission.phase === 'uncertain') {
            const confirmed =
              canConfirm() &&
              (await new Promise<boolean>((resolve) =>
                confirmTopicAction(
                  '上次回复可能已发送',
                  '请先刷新原帖核对。仍要重发可能造成重复回复。',
                  '仍要重发',
                  () => resolve(true),
                  () => resolve(false)
                )
              ));
            if (!confirmed || !acceptConfirmation())
              throw new HandledMutationError('已取消重新发送回复', 'canceled', 'canceled');
          }
          const settleReceipt = submission.begin();
          if (!settleReceipt)
            throw new HandledMutationError('回复提交状态已变化，请先核对原帖。', 'blocked', 'not_ready');
          const replyDelivery: ReplyDelivery = { dispatchState: { mayHaveSent: false } };
          let sentContent = content;
          const send = async () => {
            if (isYaohuoActionTopic(actionTopic)) {
              return runYaohuoRequest(
                (cookieHeader) =>
                  buildYaohuoReplyRequest({
                    topicId: actionTopic.id,
                    classId: actionTopic.categoryId,
                    content,
                    face,
                    sid: extractYaohuoSid(cookieHeader),
                    replyFloor: target?.floor,
                    toUserId: target?.authorId,
                    notifyTopicAuthor: files.length ? undefined : replyNotifyAuthor,
                    files
                  }),
                trace,
                ticket,
                replyDelivery,
                () => {
                  beforeSend();
                  if (files.length) {
                    if (!ownsConfirmation() || getReplyComposerIntent() !== replyComposerIntent)
                      throw new RequestCanceledError();
                    assertReplyAttachmentFiles(files);
                  }
                }
              );
            }
            if (discourseReply) {
              return runLinuxDoRequest(
                {
                  type: 'reply',
                  topicId: actionTopic.id,
                  content,
                  replyToPostNumber: target?.floor
                },
                trace,
                ticket,
                {
                  beforeSend: () => {
                    assertReplyNotEnded();
                    beforeSend();
                  },
                  replyTopic: actionTopic,
                  replyDelivery
                }
              );
            }
            sentContent = await materializeNodeSeekPolls({
              content,
              polls: submittedNodeSeekPolls,
              ticket,
              trace,
              confirmReplacement,
              beforeSend
            });
            return runNodeSeekRequest(
              buildNodeSeekReplyRequest({
                postId: actionTopic.id,
                content: sentContent,
                replyTarget: target,
                csrfToken: ''
              }),
              trace,
              ticket,
              { beforeSend, replyDelivery }
            );
          };
          let receipt: ReplyWriteReceipt;
          try {
            const result = await send();
            receipt = isNodeSeekActionTopic(actionTopic)
              ? nodeSeekReplyReceipt(result, actionTopic.id)
              : discourseReply
                ? discourseReplyReceipt(result, actionTopic.id)
                : { kind: 'confirmed' };
            if (receipt.kind === 'rejected') {
              throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
            }
            if (receipt.kind === 'unconfirmed') throw new Error(receipt.message);
            settleReceipt('confirmed');
          } catch (error) {
            const uncertain = replyDeliveryIsUnconfirmed(replyDelivery, error);
            if (error instanceof HandledMutationError && error.serverConfirmed) settleReceipt('confirmed');
            else settleReceipt(uncertain ? 'uncertain' : 'failed');
            if (uncertain) {
              const failure = mutationFailure(error);
              if (failure.outcome === 'canceled') throw error;
              const message =
                isYaohuoActionTopic(actionTopic) &&
                files.length &&
                (failure.reason === 'login_required' || failure.reason === 'verification_required')
                  ? '妖火返回登录或访问验证页，回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。'
                  : '回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。';
              if (ownsConfirmation()) notify(message);
              if (isLinuxDoCloudflareError(error)) throw error;
              throw new HandledMutationError(message, 'failure', 'unconfirmed');
            }
            if (error instanceof HandledMutationError && error.outcome === 'failure' && ownsConfirmation())
              notify(error.message);
            throw error;
          }
          if (receipt.kind === 'enqueued') {
            return {
              applyResult: ({ ticket }) => settleReply(ticket),
              successMessage: receipt.message
            };
          }
          const createdTarget = receipt.target;
          return {
            applyResult: async ({ detailKey, replyKeys, ticket }) => {
              if (!discourseReply) await settleReply(ticket);
              void queryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
              replyKeys.forEach(
                (repliesKey) =>
                  void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' })
              );
            },
            afterSuccess: async ({ ticket }) => {
              const refresh = refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                kind: 'created',
                createdTarget,
                silent: true
              });
              if (!discourseReply) return refresh;
              // The confirmed floor can load while the editor checks for newer typing.
              const [windowResult] = await Promise.allSettled([refresh, settleReply(ticket)]);
              return windowResult.status === 'fulfilled' && windowResult.value;
            },
            successMessage: (refreshed) =>
              (isNodeSeekActionTopic(actionTopic) || discourseReply) && refreshed === false
                ? '回复已提交，但暂未能显示；请手动刷新，勿重复发送'
                : '回复已提交'
          };
        }
      });
    },
    [
      assertReplyNotEnded,
      cacheKeys,
      captureConfirmation,
      detachReplyEdit,
      executeMutation,
      materializeNodeSeekPolls,
      notify,
      queryClient,
      refreshRepliesAfterWrite,
      replyComposerIntent,
      getReplyComposerIntent,
      replyContent,
      replyFace,
      replyFiles,
      replyNotifyAuthor,
      runLinuxDoRequest,
      runNodeSeekRequest,
      runYaohuoRequest,
      selectedTopic,
      siteSessionViewModels.nodeseek.currentUser?.id,
      topicCommands,
      topicComposer,
      topicDetail,
      isWritableSessionTicketCurrent
    ]
  );
  const deleteReplyConfirmed = useCallback(
    async (reply: Reply, trace: DiagnosticTrace, isCurrent: () => boolean) => {
      if (!isCurrent()) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (!actionTopic || !canDeleteTopicReply(actionTopic.source, reply, siteSessionViewModels.yaohuo)) {
        notify(actionTopic ? '当前回复不能删除' : '主题尚未加载');
        finishDiagnosticTrace(trace, 'blocked', { reason: actionTopic ? 'permission_denied' : 'not_ready' });
        return;
      }
      if (isNodeSeekActionTopic(actionTopic)) {
        notify('NodeSeek 原站没有删除评论入口');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      if (isYaohuoActionTopic(actionTopic) && !reply.deletePath) {
        notify('当前回复缺少删除链接，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (isDiscourseSource(actionTopic.source) && !reply.commentId) {
        notify('当前回复缺少评论 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      const refreshTarget: ReplyRefreshTarget =
        isYaohuoActionTopic(actionTopic) && !reply.commentId
          ? { kind: 'delete-path', deletePath: reply.deletePath! }
          : { kind: 'comment-id', commentId: reply.commentId! };
      const actionKey = topicDeleteReplyActionKey(actionTopic, refreshTarget);
      const targetPosition = replyCursorFor(
        queryClient.getQueryData<ReplyCache>(cacheKeys(actionTopic as TopicDetail).repliesKey),
        refreshTarget
      );
      const patch = () => {
        const { detailKey, replyKeys } = cacheKeys(actionTopic as TopicDetail);
        replyKeys.forEach((repliesKey) =>
          updateReplyCache(queryClient, repliesKey, (replies) => removeRepliesForRefresh(replies, refreshTarget))
        );
        queryClient.setQueryData<TopicDetail>(detailKey, (current) =>
          current
            ? {
                ...current,
                ...(typeof current.replyCount === 'number' ? { replyCount: Math.max(0, current.replyCount - 1) } : {}),
                replies: removeRepliesForRefresh(current.replies, refreshTarget)
              }
            : current
        );
      };
      await executeMutation(actionTopic as TopicDetail, {
        actionKey,
        busy: true,
        decision: { action: 'delete', reply },
        trace,
        isCurrent,
        task: async (ticket) => {
          await runReplyChange({
            queryClient,
            ticket,
            actionKey,
            notify,
            isCurrent,
            send: (replyDelivery, beforeSend) =>
              isYaohuoActionTopic(actionTopic)
                ? runYaohuoRequest(
                    (cookieHeader) =>
                      buildYaohuoDeleteReplyRequest({
                        deletePath: reply.deletePath || '',
                        expectedTopicId: actionTopic.id,
                        expectedReplyId: reply.commentId,
                        sid: extractYaohuoSid(cookieHeader)
                      }),
                    trace,
                    ticket,
                    replyDelivery,
                    beforeSend
                  )
                : runLinuxDoRequest(
                    {
                      type: 'delete-post',
                      postId: reply.commentId || 0
                    },
                    trace,
                    ticket,
                    { replyDelivery, beforeSend, replyChangeTopicId: actionTopic.id }
                  )
          });
          return {
            applyResult: ({ replyKeys }) => {
              patch();
              replyKeys.forEach(
                (repliesKey) =>
                  void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' })
              );
            },
            afterSuccess: () =>
              refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                kind: 'deleted',
                silent: true,
                target: refreshTarget,
                ...(targetPosition ? { position: targetPosition } : {})
              }),
            successMessage: '回复已删除'
          };
        }
      });
    },
    [
      cacheKeys,
      executeMutation,
      notify,
      queryClient,
      refreshRepliesAfterWrite,
      runLinuxDoRequest,
      runYaohuoRequest,
      siteSessionViewModels.yaohuo,
      selectedTopic,
      topicDetail
    ]
  );
  const deleteReply = useCallback(
    (reply: Reply) => {
      const trace = beginDiagnosticTrace('reply', 'delete', detail ? { source: detail.source } : {});
      if (!canDeleteTopicReply(detail?.source, reply, siteSessionViewModels.yaohuo)) {
        notify('当前回复不能删除');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'permission_denied' });
        return;
      }
      const quote = detail?.source === 'yaohuo' ? reply.yaohuoDeleteQuote : undefined;
      if (
        detail?.source === 'yaohuo' &&
        (!quote || !reply.deletePath || quote.userId !== siteSessionViewModels.yaohuo.currentUser?.id)
      ) {
        if (openOriginalPage) openOriginalPage(yaohuoOriginalFloorUrl(detail, reply.floor));
        else notify('请在原站查看删除费用并确认。');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const isCurrent = captureConfirmation();
      confirmTopicAction(
        '删除回复',
        quote
          ? '删除此回复将扣除 ' +
              quote.money +
              ' ' +
              quote.currency +
              ' 和 ' +
              quote.experience +
              ' 经验。' +
              (quote.attachments ? '同时删除 ' + quote.attachments + ' 个附件。' : '')
          : '确认删除这条回复？',
        '删除',
        () => void deleteReplyConfirmed(reply, trace, isCurrent),
        () => finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' })
      );
    },
    [captureConfirmation, deleteReplyConfirmed, detail, notify, openOriginalPage, siteSessionViewModels.yaohuo]
  );
  useEffect(() => {
    if (
      active &&
      detail?.closed &&
      (detail.source !== 'linuxdo' || detail.canCreatePost !== true) &&
      replyComposerIntent.kind !== 'closed' &&
      replyComposerIntent.kind !== 'edit'
    ) {
      detachReplyEdit();
      notify(topicActionDecisionMessage(decisionFor({ action: 'reply' })));
    }
  }, [
    active,
    detail?.canCreatePost,
    detail?.closed,
    detail?.source,
    decisionFor,
    detachReplyEdit,
    notify,
    replyComposerIntent.kind
  ]);
  useEffect(() => {
    if (replyComposerIntent.kind !== 'edit') return;
    const target = replyComposerIntent.target;
    if (
      !selectedTopic ||
      target.topicId !== selectedTopic.id ||
      target.ticket.source !== selectedTopic.source ||
      !isWritableSessionTicketCurrent(target.ticket) ||
      !topicReplies.some(
        (reply) =>
          reply.commentId === target.commentId &&
          (selectedTopic.source === 'nodeseek'
            ? canEditNodeSeekReply(reply, nodeSeekUserIdForSession(siteSessionViewModels.nodeseek))
            : reply.canEdit === true)
      )
    ) {
      detachReplyEdit(target);
    }
  }, [
    isWritableSessionTicketCurrent,
    replyComposerIntent,
    selectedTopic,
    sessionEpochs,
    siteSessionViewModels,
    topicReplies,
    detachReplyEdit
  ]);
  return { editReply, submitReply, deleteReply };
}

function topicReplyTargetKey(topic: Topic, edit: ReplyEditTarget | null) {
  if (topic.source === 'linuxdo' && (edit?.isPrivateMessage ?? ('isPrivateMessage' in topic && topic.isPrivateMessage)))
    return linuxDoPrivateConversationTarget(topic.id);
  const key = topicKey(topic);
  return edit ? 'topic-edit-reply:' + key + ':' + edit.commentId : 'topic-reply:' + key;
}

export function useTopicActionsController({
  active,
  openOriginalPage,
  isRouteFocused,
  sessionEpochs,
  linuxDoUserAgent,
  showLinuxDoVerification,
  ensureNodeImageApiKey,
  ensureWritableSession,
  fetcher,
  isWritableSessionTicketCurrent,
  getNodeSeekUserAgent,
  notify,
  onSessionExpired,
  requestAccountRecheck,
  readGateway,
  replyWindowOwner,
  refreshTopicReplies,
  refreshWholeTopic,
  siteSessionViewModels,
  topicDetail,
  topicReplies,
  topicSession
}: TopicActionsRuntime) {
  const queryClient = useQueryClient();
  const pendingActionReservationsRef = useRef(new Set<string>());
  const activeRef = useCommittedRef(active);
  const sessionEpochsRef = useCommittedRef(sessionEpochs);
  const writableTicketCurrentRef = useCommittedRef(isWritableSessionTicketCurrent);
  const {
    state: { replyComposerIntent, replyOrder, selectedTopic },
    commands: { composer: topicComposer, topic: topicCommands }
  } = topicSession;
  const replyOrderRef = useCommittedRef(replyOrder);
  const refreshTopicRepliesRef = useCommittedRef(refreshTopicReplies);
  const refreshWholeTopicRef = useCommittedRef(refreshWholeTopic);
  const replyComposerIntentRef = useCommittedRef(replyComposerIntent);
  const getReplyComposerIntent = useCallback(() => replyComposerIntentRef.current, [replyComposerIntentRef]);
  const currentWritableTicket = useCallback(
    (ticket: WritableSessionTicket) => writableTicketCurrentRef.current(ticket),
    [writableTicketCurrentRef]
  );
  const detail = currentTopicActionTopic(topicDetail, selectedTopic);
  const actionSource = detail?.source;
  const authenticatedFetcher = useMemo(
    () => (actionSource ? rejectUnauthorizedResponse(actionSource, fetcher) : fetcher),
    [actionSource, fetcher]
  );
  const reportAccountError = useCallback(
    (error: unknown, ticket: WritableSessionTicket | undefined, trace: DiagnosticTrace, ownsRoute?: () => boolean) => {
      if (!ticket || !activeRef.current || !writableTicketCurrentRef.current(ticket)) return;
      if (isRawUnauthorized(error)) onSessionExpired(ticket.source, ticket.sessionEpoch);
      else if (ticket.source === 'linuxdo') {
        if (errorRequiresAccountRecheck(error))
          requestAccountRecheck(ticket.source, ticket.sessionEpoch, trace.traceId);
        else if (isLinuxDoCloudflareError(error) && ownsRoute?.())
          showLinuxDoVerification(errorMessage(error), { kind: 'website', isCurrent: ownsRoute });
      }
    },
    [activeRef, writableTicketCurrentRef, onSessionExpired, requestAccountRecheck, showLinuxDoVerification]
  );
  const nodeSeekUserId = nodeSeekUserIdForSession(siteSessionViewModels.nodeseek);
  const [stardustPayments] = useState(createStardustPayments);
  const stardustPayer = siteSessionIdentityKey(siteSessionViewModels.nodeseek);
  const stardustReadScope =
    active && isNodeSeekActionTopic(detail) ? JSON.stringify([detail.id, stardustPayer, sessionEpochs.nodeseek]) : null;
  const stardustScopeRef = useCommittedRef(stardustReadScope);
  const detachReplyEdit = topicComposer.detachEdit;

  const confirmationSource = detail && isSessionSource(detail.source) ? detail.source : undefined;
  const confirmationSession = confirmationSource ? siteSessionViewModels[confirmationSource] : undefined;
  const confirmationIdentity = confirmationSession?.canWrite ? siteSessionIdentityKey(confirmationSession) : undefined;
  const confirmationEpoch = confirmationSource ? sessionEpochs[confirmationSource] : undefined;
  const confirmationTopic = active && detail ? topicKey(detail) : undefined;
  const actionReceiptKey = useMemo(
    () =>
      confirmationSource && confirmationTopic && confirmationIdentity && confirmationEpoch !== undefined
        ? forumWriteReceiptKeys.topicActions(confirmationSource, {
            topicKey: confirmationTopic,
            identityKey: confirmationIdentity,
            sessionEpoch: confirmationEpoch
          })
        : null,
    [confirmationSource, confirmationTopic, confirmationIdentity, confirmationEpoch]
  );
  const unknownActions = useWriteReceiptData<Record<string, true>>(actionReceiptKey);
  const pendingNodeSeekChecks = useSyncExternalStore(
    nodeSeekInteractionChecks.subscribe,
    nodeSeekInteractionChecks.snapshot
  );
  const needsActionCheck = useCallback(
    (actionKey: string) =>
      confirmationSource === 'nodeseek'
        ? Boolean(
            confirmationIdentity &&
            pendingNodeSeekChecks.has(nodeSeekInteractionCheckKey(confirmationIdentity, actionKey))
          )
        : Boolean(
            unknownActions?.[actionKey] ||
            (actionReceiptKey && queryClient.getQueryData<Record<string, true>>(actionReceiptKey)?.[actionKey])
          ),
    [actionReceiptKey, confirmationIdentity, confirmationSource, pendingNodeSeekChecks, queryClient, unknownActions]
  );
  const setUnknownAction = useCallback(
    (actionKey: string, unknown: boolean) => {
      if (!actionReceiptKey) return;
      const previous = queryClient.getQueryData<Record<string, true>>(actionReceiptKey);
      if (unknown) {
        if (!previous?.[actionKey]) queryClient.setQueryData(actionReceiptKey, { ...previous, [actionKey]: true });
      } else if (previous?.[actionKey]) {
        const next = { ...previous };
        delete next[actionKey];
        if (Object.keys(next).length) queryClient.setQueryData(actionReceiptKey, next);
        else queryClient.removeQueries({ queryKey: actionReceiptKey, exact: true });
      }
    },
    [actionReceiptKey, queryClient]
  );
  const pollRulesQuery = linuxDoPollCapabilitiesQuery(confirmationIdentity, confirmationEpoch, async ({ signal }) => {
    const ticket = await ensureWritableSession('linuxdo');
    const trace = beginDiagnosticTrace('reply', 'load-poll-capabilities', { source: 'linuxdo' });
    const ownsRoute = captureConfirmation();
    const assertCurrent = () => {
      if (
        ticket.identityKey !== confirmationIdentity ||
        ticket.sessionEpoch !== confirmationEpoch ||
        !currentWritableTicket(ticket) ||
        signal.aborted
      )
        throw new RequestCanceledError();
    };
    try {
      assertCurrent();
      const rules = await fetchLinuxDoPollCapabilities({
        fetcher: withFetchGuard(withDiagnosticFetcher(trace, authenticatedFetcher), assertCurrent),
        expectedIdentityKey: ticket.identityKey,
        userAgent: linuxDoUserAgent(),
        signal
      });
      assertCurrent();
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: rules.groups.length });
      return rules;
    } catch (error) {
      reportAccountError(error, ticket, trace, ownsRoute);
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: normalizeDiagnosticReason(error) });
      throw error;
    }
  });
  const checkRestrictedVotes =
    active &&
    confirmationSource === 'linuxdo' &&
    Boolean(confirmationIdentity) &&
    (topicDetail?.polls?.some((poll) => poll.restrictedGroups?.length) ||
      topicReplies.some((reply) => reply.polls?.some((poll) => poll.restrictedGroups?.length)));
  const { data: pollRules } = useQuery({
    ...pollRulesQuery,
    enabled: Boolean(checkRestrictedVotes),
    refetchOnMount: true
  });
  const confirmationOwner = useRef<{ topic: string; ticket: WritableSessionTicket } | null>(null);
  useLayoutEffect(() => {
    if (!confirmationTopic || !confirmationSource || !confirmationIdentity || confirmationEpoch === undefined) return;
    confirmationOwner.current = {
      topic: confirmationTopic,
      ticket: { source: confirmationSource, identityKey: confirmationIdentity, sessionEpoch: confirmationEpoch }
    };
    return () => {
      confirmationOwner.current = null;
    };
  }, [confirmationTopic, confirmationSource, confirmationIdentity, confirmationEpoch]);
  const captureConfirmation = useCallback(() => {
    const owner = confirmationOwner.current;
    return () =>
      Boolean(
        owner &&
        confirmationOwner.current === owner &&
        owner.topic === confirmationTopic &&
        owner.ticket.identityKey === confirmationIdentity &&
        owner.ticket.sessionEpoch === confirmationEpoch &&
        (!isRouteFocused || isRouteFocused()) &&
        currentWritableTicket(owner.ticket)
      );
  }, [confirmationTopic, confirmationIdentity, confirmationEpoch, currentWritableTicket, isRouteFocused]);
  const policyContentRef = useCommittedRef({ topicDetail, topicReplies });

  const policyScope = `${detail?.source}:${detail?.id}:${sessionEpochs.linuxdo}:${siteSessionViewModels.linuxdo.currentUser?.id}`;
  const policyScopeRef = useCommittedRef(policyScope);
  const policyIdentityKey = siteSessionIdentityKey(siteSessionViewModels.linuxdo);
  const policyAccount = useMemo(
    () => ({ identityKey: policyIdentityKey, sessionEpoch: sessionEpochs.linuxdo }),
    [policyIdentityKey, sessionEpochs.linuxdo]
  );
  const [policyRequest, setPolicyRequest] = useState<PolicyOperationSnapshot>(null);
  const [policies] = useState(() =>
    createDiscoursePolicyOperation({
      isCurrentScope: (scope) => policyScopeRef.current === scope,
      publish: setPolicyRequest
    })
  );
  const policyBusy = policyRequestBusy(policyRequest);
  const policyState = useDiscoursePolicyState(detail?.source === 'linuxdo' ? policyAccount : undefined);
  const policySubmissions = useMemo(
    () =>
      Object.fromEntries(
        [topicDetail?.policy, ...topicReplies.map((reply) => reply.policy)].flatMap((policy) => {
          if (!policy) return [];
          const blocker = selectDiscoursePolicyWriteBlock(policyState, policy);
          return blocker ? [[policy.postId, blocker] as const] : [];
        })
      ),
    [policyState, topicDetail?.policy, topicReplies]
  );
  const [boostComposer, setBoostComposer] = useState<{ postId: number; content: string } | null>(null);
  const boostDraftsRef = useRef(new Map<number, string>());
  useLayoutEffect(() => {
    setBoostComposer(null);
    boostDraftsRef.current.clear();
  }, [policyScope]);
  useLayoutEffect(() => {
    if (!active) setBoostComposer(null);
  }, [active]);
  useLayoutEffect(() => {
    policies.cancel();
    return policies.cancel;
  }, [active, policyScope, siteSessionViewModels.linuxdo.canWrite, policies]);
  const mutationSource = detail?.source || 'nodeseek';
  const mutationTopicId = detail?.id || 'global';
  const mutationKey = useMemo(
    () => forumMutationKeys.topic(mutationSource, mutationTopicId),
    [mutationSource, mutationTopicId]
  );
  const mutationScope = `forum:${mutationSource}:topic:${mutationTopicId}`;
  const baseDecisionFor = useCallback<TopicActionDecisionFor>(
    (request) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic) as TopicDetail | null;
      const account =
        actionTopic && isSessionSource(actionTopic.source) ? siteSessionViewModels[actionTopic.source] : undefined;
      let objectAllowed = request.objectAllowed;
      let targetPresent = request.targetPresent;
      let alreadyComplete = request.alreadyComplete;
      const interactionTarget = request.target || request.reply;
      if (request.action === 'reply' || request.action === 'upload') {
        objectAllowed ??= Boolean(request.reply?.canEdit) || canSubmitReplyToTopic(actionTopic);
      } else if (request.action === 'edit') {
        objectAllowed ??=
          request.reply && actionTopic?.source === 'nodeseek'
            ? canEditNodeSeekReply(request.reply, nodeSeekUserId)
            : request.reply?.canEdit === true;
        targetPresent ??= Boolean(
          request.reply?.commentId && (request.reply.contentMarkdown || actionTopic?.source === 'linuxdo')
        );
      } else if (request.action === 'delete') {
        objectAllowed ??= canDeleteTopicReply(actionTopic?.source, request.reply, siteSessionViewModels.yaohuo);
        targetPresent ??= Boolean(request.reply?.commentId || request.reply?.deletePath || request.reply?.floor);
      } else if (request.action === 'like' && interactionTarget) {
        objectAllowed ??= isDiscourseSource(actionTopic?.source)
          ? !actionTopic?.archived && canToggleDiscourseLike(interactionTarget)
          : interactionTarget.canLike !== false;
        targetPresent ??= Boolean(interactionTarget.commentId);
        if (actionTopic?.source === 'nodeseek' && request.interaction) {
          const completedField = {
            upvote: 'upvoted',
            like: 'liked',
            dislike: 'disliked'
          }[request.interaction] as 'upvoted' | 'liked' | 'disliked';
          alreadyComplete ??= interactionTarget[completedField] === true;
        }
      } else if (request.action === 'boost' && interactionTarget) {
        objectAllowed ??=
          interactionTarget.siteExtension?.canBoost === true &&
          !('systemAction' in interactionTarget && interactionTarget.systemAction);
        targetPresent ??= Boolean(interactionTarget.commentId);
      } else if (request.action === 'vote') {
        const groups = request.poll?.restrictedGroups;
        objectAllowed ??=
          !request.poll?.closed &&
          (!groups?.length || Boolean(pollRules?.viewerGroups?.some((group) => groups.includes(group))));
        targetPresent ??= Boolean(request.poll);
        alreadyComplete ??= request.poll?.voted === true;
      } else if (request.action === 'manage-poll') {
        objectAllowed ??= Boolean(nodeSeekUserId && request.poll?.ownerId === String(nodeSeekUserId));
        targetPresent ??= Boolean(request.poll?.id);
        alreadyComplete ??= request.poll?.closed === true;
      }
      return decideTopicAction({
        account,
        action: request.action,
        alreadyComplete,
        objectAllowed,
        pending: request.pending,
        reply: request.reply,
        targetPresent,
        topic: actionTopic
      });
    },
    [nodeSeekUserId, pollRules, selectedTopic, siteSessionViewModels, topicDetail]
  );
  const mutation = useMutation<MutationCompletion, unknown, MutationVariables>({
    mutationKey,
    scope: { id: mutationScope },
    mutationFn: async (variables) => {
      if (variables.isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      const decision = baseDecisionFor(variables.decision);
      if (!decision.allowed) {
        throw new HandledMutationError(
          topicActionDecisionMessage(decision),
          'blocked',
          decision.reason === 'identity-pending' ? 'identity_pending' : 'permission_denied'
        );
      }
      if (!isWritableSessionTicketCurrent(variables.ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
      }
      await Promise.all([
        queryClient.cancelQueries({ queryKey: variables.detailKey, exact: true }),
        ...variables.replyKeys.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true }))
      ]);
      if (variables.isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      if (!isWritableSessionTicketCurrent(variables.ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
      }
      if (
        variables.editTarget &&
        !replyEditTargetIsCurrent(
          variables.editTarget,
          variables.ticket,
          variables.source,
          variables.topicId,
          queryClient.getQueryData<ReplyCache>(variables.repliesKey)
        )
      ) {
        detachReplyEdit(variables.editTarget);
        notify(STALE_REPLY_EDIT_MESSAGE);
        throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied');
      }
      const rollbackOptimistic = variables.applyOptimistic?.(variables);
      markDiagnosticStage(variables.trace, 'apply', {
        source: variables.source,
        state: variables.applyOptimistic ? 'optimistic' : 'pending',
        localApplied: Boolean(variables.applyOptimistic)
      });
      try {
        if (!isWritableSessionTicketCurrent(variables.ticket)) {
          throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
        }
        return await variables.task(variables.ticket);
      } catch (error) {
        const failure = mutationFailure(error);
        if (rollbackOptimistic && !failure.serverConfirmed) {
          rollbackOptimistic();
          markDiagnosticStage(variables.trace, 'rollback', { source: variables.source, state: 'local' });
        }
        if (
          isRawUnauthorized(error) &&
          isWritableSessionTicketCurrent(variables.ticket) &&
          variables.isCurrent?.() !== false
        ) {
          const message = errorMessage(error);
          notify(message);
          reportAccountError(error, variables.ticket, variables.trace);
          throw new HandledMutationError(message, 'failure', 'login_required');
        }
        if (
          variables.source === 'linuxdo' &&
          errorRequiresAccountRecheck(error) &&
          isWritableSessionTicketCurrent(variables.ticket) &&
          variables.isCurrent?.() !== false
        ) {
          reportAccountError(error, variables.ticket, variables.trace);
        }
        throw error;
      }
    },
    onSuccess: async (completion, variables) => {
      if (!writableTicketCurrentRef.current(variables.ticket) || variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed: true
        });
        return;
      }
      await completion.applyResult?.(variables);
      const refreshed =
        writableTicketCurrentRef.current(variables.ticket) && variables.isCurrent?.() !== false
          ? await completion.afterSuccess?.(variables)
          : undefined;
      if (!writableTicketCurrentRef.current(variables.ticket) || variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed: true
        });
        return;
      }
      const message =
        typeof completion.successMessage === 'function'
          ? completion.successMessage(refreshed)
          : completion.successMessage;
      if (message) notify(message);
      finishDiagnosticTrace(variables.trace, refreshed === false ? 'partial' : 'success', {
        source: variables.source,
        serverConfirmed: true,
        ...(refreshed === false ? { reason: 'refresh_failed' } : {})
      });
    }
  });

  const pendingVariables = useMutationState<MutationVariables>({
    filters: { mutationKey, status: 'pending' },
    select: (entry) => entry.state.variables as MutationVariables
  });
  const decisionFor = useCallback<TopicActionDecisionFor>(
    (request) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const target = request.target || request.reply;
      const postInteraction =
        request.interaction || (request.action === 'like' || request.action === 'boost' ? request.action : undefined);
      const actionKey =
        request.actionKey ||
        (actionTopic && postInteraction && target?.commentId
          ? topicActionStateKey({
              topicKey: topicKey(actionTopic),
              targetId: target.commentId,
              action: postInteraction
            })
          : actionTopic && request.action === 'vote' && request.poll
            ? topicPollVoteActionKey(topicKey(actionTopic), request.poll)
            : actionTopic && request.action === 'bookmark'
              ? actionTopic.source === 'yaohuo'
                ? yaohuoFavoriteActionKey(topicKey(actionTopic))
                : topicActionStateKey({
                    topicKey: topicKey(actionTopic),
                    targetId: actionTopic.id,
                    action: actionTopic.source === 'nodeseek' ? 'collection' : 'bookmark'
                  })
              : undefined);
      const discourseBookmarkIncomplete =
        request.action === 'bookmark' &&
        isDiscourseSource(actionTopic?.source) &&
        ((actionTopic as TopicDetail).bookmarked === undefined ||
          ((actionTopic as TopicDetail).bookmarked === true && !(actionTopic as TopicDetail).bookmarkId));
      const verify =
        Boolean(actionKey && needsActionCheck(actionKey)) ||
        discourseBookmarkIncomplete ||
        (request.action === 'bookmark' &&
          actionTopic?.source === 'yaohuo' &&
          (actionTopic as TopicDetail).bookmarked === undefined);
      const decision = baseDecisionFor({
        ...request,
        ...(verify ? { alreadyComplete: false, objectAllowed: true } : {}),
        pending:
          request.pending === true ||
          Boolean(actionKey && pendingVariables.some((variables) => variables?.actionKey === actionKey))
      });
      return verify && decision.allowed ? { allowed: true, reason: 'verify' } : decision;
    },
    [baseDecisionFor, needsActionCheck, pendingVariables, selectedTopic, topicDetail]
  );
  const decisionForRef = useCommittedRef(decisionFor);

  const assertReplyNotEnded = useCallback(() => {
    const decision = decisionForRef.current({ action: 'reply' });
    if (['topic-ended', 'topic-closed', 'object-forbidden'].includes(decision.reason)) {
      throw new HandledMutationError(topicActionDecisionMessage(decision), 'blocked', 'permission_denied');
    }
  }, [decisionForRef]);

  const cacheKeys = useCallback(
    (actionTopic: Topic, ticket?: WritableSessionTicket, quotedFloor?: number): ActionCacheKeys => {
      const scope = ticket
        ? { ...sessionEpochsRef.current, [ticket.source]: ticket.sessionEpoch }
        : sessionEpochsRef.current;
      const detailKey = forumQueryKeys.topic({
        expectPrivateMessage: selectedTopic?.isPrivateMessage,
        source: actionTopic.source,
        topicId: actionTopic.id,
        readPlanScope: readGateway.getReadPlan(actionTopic.source, 'topic').cacheScope,
        scope
      });
      const repliesReadPlanScope = readGateway.getReadPlan(actionTopic.source, 'replies').cacheScope;
      const replyKeys = forumReplyWindowKeys(queryClient, detailKey, repliesReadPlanScope);
      const owned = forumQueryKeys.replies(detailKey, replyOrderRef.current, repliesReadPlanScope, replyWindowOwner);
      const quotePlan =
        quotedFloor && actionTopic.source === 'linuxdo' ? readGateway.getReadPlan('linuxdo', 'reply') : null;
      return {
        detailKey,
        replyKeys,
        repliesReadPlanScope,
        ...(quotedFloor && quotePlan?.state === 'ready' && quotePlan.lane === 'authenticated'
          ? {
              quotedReplyKey: forumQueryKeys.reply({
                postNumber: quotedFloor,
                readPlanScope: quotePlan.cacheScope,
                scope,
                source: actionTopic.source,
                topicId: actionTopic.id
              })
            }
          : {}),
        repliesKey: queryClient.getQueryData(owned)
          ? owned
          : forumQueryKeys.replies(detailKey, replyOrderRef.current, repliesReadPlanScope)
      };
    },
    [queryClient, readGateway, replyOrderRef, replyWindowOwner, selectedTopic?.isPrivateMessage, sessionEpochsRef]
  );

  const applyPollResult = useCallback(
    ({ actionTopic, confirmedPoll, optionIds, poll }: PollResultApplication) => {
      const patch = {
        pollId: poll.id,
        pollName: poll.name,
        pollPostId: poll.postId,
        optionIds,
        ...(confirmedPoll ? { confirmedPoll } : {})
      };
      const { detailKey, replyKeys } = cacheKeys(actionTopic);
      queryClient.setQueryData<TopicDetail>(
        detailKey,
        (current) => applyPollVoteToTopic(current || null, patch) || current
      );
      replyKeys.forEach((repliesKey) =>
        updateReplyCache(queryClient, repliesKey, (replies) =>
          applyPollVoteToReplies(replies, patch, actionTopic.source)
        )
      );
    },
    [cacheKeys, queryClient]
  );

  const refreshRepliesAfterWrite = useCallback(
    async (actionTopic: TopicDetail, trace: DiagnosticTrace, command: ReplyRefreshCommand) => {
      if (!activeRef.current) {
        markDiagnosticStage(trace, 'apply', { source: actionTopic.source, state: 'inactive-route' });
        return true;
      }
      if (topicCommands.getCurrentKey() !== topicKey(actionTopic)) {
        const { detailKey, replyKeys } = cacheKeys(actionTopic);
        replyKeys.forEach((queryKey) => {
          const { windowOwner } = queryKey.at(-1) as { windowOwner?: string };
          if (windowOwner) {
            void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
          } else {
            queryClient.removeQueries({ queryKey, exact: true });
          }
        });
        queryClient.removeQueries({ queryKey: detailKey, exact: true });
        markDiagnosticStage(trace, 'apply', { source: actionTopic.source, state: 'cache-removed' });
        return true;
      }
      const outcome = await refreshTopicRepliesRef.current(command, trace);
      return outcome === 'completed' || outcome === true;
    },
    [activeRef, cacheKeys, queryClient, refreshTopicRepliesRef, topicCommands]
  );

  const executeMutation = useCallback(
    async (actionTopic: TopicDetail, variables: MutationInput) => {
      const ownsConfirmation = captureConfirmation();
      if (variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return false;
      }
      const reservationKey = `${actionTopic.source}:${actionTopic.id}:${variables.actionKey}`;
      const duplicate = queryClient
        .getMutationCache()
        .getAll()
        .some((entry) => {
          const pending = entry.state.variables as MutationVariables | undefined;
          return (
            entry.state.status === 'pending' &&
            pending?.actionKey === variables.actionKey &&
            pending.source === actionTopic.source &&
            pending.topicId === actionTopic.id
          );
        });
      let request = variables.decision;
      if (variables.isCurrent) {
        const { topicDetail: currentTopic, topicReplies: currentReplies } = policyContentRef.current;
        const reply = request.action === 'delete' ? request.reply : undefined;
        const poll = actionTopic.source === 'nodeseek' ? request.poll : undefined;
        if (reply) {
          const key = replyKey(reply);
          const currentReply = currentReplies.find((item) => replyKey(item) === key);
          if (currentReply) request = { ...request, reply: currentReply };
        } else if (poll?.id) {
          const matchesPoll = (item: TopicPoll) => item.id === poll.id;
          const currentPoll =
            currentTopic?.polls?.find(matchesPoll) ??
            currentReplies.flatMap((item) => item.polls ?? []).find(matchesPoll);
          if (currentPoll) request = { ...request, poll: currentPoll };
        }
      }
      const decision = decisionForRef.current({
        ...request,
        pending: duplicate || pendingActionReservationsRef.current.has(reservationKey)
      });
      if (!decision.allowed) {
        const message = topicActionDecisionMessage(decision);
        if (message) notify(message);
        finishDiagnosticTrace(variables.trace, 'blocked', {
          source: actionTopic.source,
          reason: normalizeDiagnosticReason({ reason: decision.reason })
        });
        return false;
      }
      pendingActionReservationsRef.current.add(reservationKey);
      let ticket: WritableSessionTicket | undefined;
      try {
        if (!isSessionSource(actionTopic.source)) {
          throw new WritableSessionBlockedError('当前来源不支持写操作', 'login_required');
        }
        ticket = await ensureWritableSession(actionTopic.source);
        const keys = cacheKeys(actionTopic, ticket, variables.editTarget?.floor);
        if (variables.isCurrent?.() === false) {
          finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
          return false;
        }
        if (variables.editTarget) {
          if (
            !replyEditTargetIsCurrent(
              variables.editTarget,
              ticket,
              actionTopic.source,
              actionTopic.id,
              queryClient.getQueryData<ReplyCache>(keys.repliesKey)
            )
          ) {
            detachReplyEdit(variables.editTarget);
            notify(STALE_REPLY_EDIT_MESSAGE);
            finishDiagnosticTrace(variables.trace, 'blocked', {
              source: actionTopic.source,
              reason: 'permission_denied'
            });
            return false;
          }
        }
        await mutation.mutateAsync({
          ...variables,
          ...keys,
          decision: request,
          ticket,
          source: actionTopic.source,
          topicId: actionTopic.id
        });
        return true;
      } catch (error) {
        const challenge = isLinuxDoCloudflareError(error);
        const failure = mutationFailure(
          error,
          challenge || error instanceof WritableSessionBlockedError ? 'blocked' : 'failure'
        );
        const verificationCurrent = () => ownsConfirmation() && variables.isCurrent?.() !== false;
        const current =
          (!ticket || writableTicketCurrentRef.current(ticket)) &&
          variables.isCurrent?.() !== false &&
          (!challenge || verificationCurrent());
        if (current && challenge)
          showLinuxDoVerification(failure.message, { kind: 'website', isCurrent: verificationCurrent });
        else if (current && failure.outcome !== 'canceled' && !(error instanceof HandledMutationError))
          notify(failure.message);
        const outcome = current || failure.outcome === 'canceled' ? failure.outcome : 'stale';
        finishDiagnosticTrace(variables.trace, outcome, {
          source: actionTopic.source,
          reason: outcome === 'stale' ? 'stale' : challenge ? 'verification_required' : failure.reason,
          ...(failure.serverConfirmed ? { serverConfirmed: true } : {})
        });
        return false;
      } finally {
        pendingActionReservationsRef.current.delete(reservationKey);
      }
    },
    [
      cacheKeys,
      captureConfirmation,
      decisionForRef,
      detachReplyEdit,
      ensureWritableSession,
      mutation.mutateAsync,
      notify,
      policyContentRef,
      queryClient,
      writableTicketCurrentRef,
      showLinuxDoVerification
    ]
  );

  const assertWritableTicket = useCallback(
    (ticket: WritableSessionTicket, serverConfirmed = false) => {
      if (!isWritableSessionTicketCurrent(ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale', serverConfirmed);
      }
    },
    [isWritableSessionTicketCurrent]
  );

  const runNodeSeekRequest = useCallback(
    async (
      request: NodeSeekActionRequest,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      { beforeSend, dispatchState, notifyFailure = true, pollCreation, replyDelivery }: NodeSeekRequestOptions = {}
    ) => {
      assertWritableTicket(ticket);
      markDiagnosticStage(trace, 'credential', {
        source: 'nodeseek',
        state: 'ready',
        hasCredential: true,
        credentialSource: 'managed-cookie-jar'
      });
      try {
        assertWritableTicket(ticket);
        const result = await runNodeSeekAction({
          fetcher: withRequestBeforeSend(
            observeReplyDelivery(withDiagnosticFetcher(trace, authenticatedFetcher), replyDelivery),
            () => {
              assertWritableTicket(ticket);
              beforeSend?.();
            },
            pollCreation?.dispatchState ?? replyDelivery?.dispatchState ?? dispatchState
          ),
          request,
          userAgent: getNodeSeekUserAgent()
        });
        // The remote object belongs to the captured account even if the UI ticket changed during the request.
        if (pollCreation) await pollCreation.persistResult(result);
        const serverConfirmed = (!dispatchState && !replyDelivery) || isConfirmedNodeSeekAction(result);
        markDiagnosticStage(trace, 'transport', {
          source: 'nodeseek',
          state: serverConfirmed ? 'confirmed' : 'body-ready',
          ...(serverConfirmed ? { serverConfirmed: true } : {})
        });
        assertWritableTicket(ticket, serverConfirmed);
        return result;
      } catch (error) {
        if (error instanceof HandledMutationError) throw error;
        if (isRawUnauthorized(error)) throw error;
        if (!(
          pollCreation &&
          error &&
          typeof error === 'object' &&
          (error as { serverRejected?: unknown }).serverRejected
        ))
          assertWritableTicket(ticket);
        const message = errorMessage(error);
        if (notifyFailure && !replyDelivery) notify(message);
        throw new HandledMutationError(
          message,
          'failure',
          normalizeDiagnosticReason(error),
          false,
          Boolean(error && typeof error === 'object' && (error as { serverRejected?: unknown }).serverRejected)
        );
      }
    },
    [assertWritableTicket, authenticatedFetcher, getNodeSeekUserAgent, notify]
  );

  const actionBusy = policyBusy || pendingVariables.some((variables) => variables?.busy !== false);
  const replyImageUploading = pendingVariables.some((variables) => variables?.decision.action === 'upload');

  const materializeNodeSeekPolls = useCallback(
    async ({
      content,
      polls,
      ticket,
      trace,
      confirmReplacement,
      beforeSend
    }: {
      content: string;
      polls: PendingNodeSeekPoll[];
      ticket: WritableSessionTicket;
      trace: DiagnosticTrace;
      confirmReplacement(poll: PendingNodeSeekPoll): Promise<boolean>;
      beforeSend(): void;
    }) => {
      try {
        return await materializePendingNodeSeekPolls({
          content,
          polls,
          identityKey: ticket.identityKey,
          assertCurrent: () => assertWritableTicket(ticket),
          confirmReplacement,
          createPoll: (poll, pollCreation) =>
            runNodeSeekRequest(buildNodeSeekPollCreateRequest({ poll }), trace, ticket, { beforeSend, pollCreation }),
          notify
        });
      } catch (error) {
        if (error instanceof PendingNodeSeekPollError)
          throw new HandledMutationError(
            error.message,
            error.outcome,
            error.outcome === 'canceled' ? 'canceled' : 'invalid_response'
          );
        throw error;
      }
    },
    [assertWritableTicket, notify, runNodeSeekRequest]
  );

  const runYaohuoRequest = useCallback(
    async (
      requestFactory: (cookieHeader: string) => YaohuoActionRequest,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      replyDelivery?: ReplyDelivery,
      beforeSend?: () => void,
      favoriteDelivery?: ReplyDelivery
    ) => {
      assertWritableTicket(ticket);
      const draftRequest = requestFactory('');
      const writingReply =
        draftRequest.method === 'POST' &&
        (draftRequest.path === '/bbs/book_re.aspx' || draftRequest.path === YAOHUO_FILE_REPLY_PATH);
      const actionUrl = new URL(draftRequest.path, YAOHUO_BASE_URL).toString();
      const cookieRead = await readManagedCookieHeader(actionUrl);
      assertWritableTicket(ticket);
      if (cookieRead.status !== 'ok') {
        throw new HandledMutationError(
          cookieRead.status === 'error' ? cookieRead.message : '当前安装包不支持读取 WebView Cookie',
          'blocked',
          'identity_pending'
        );
      }
      try {
        assertWritableTicket(ticket);
        if (writingReply) assertReplyNotEnded();
        const actionFetcher = withDiagnosticFetcher(trace, authenticatedFetcher);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          if (writingReply) assertReplyNotEnded();
          beforeSend?.();
        };
        const result = await runYaohuoAction({
          trace,
          fetcher: (input, init) => {
            const target = new URL(input);
            const favoriteCommit =
              favoriteDelivery &&
              ((target.pathname.toLowerCase() === '/bbs/share.aspx' &&
                (init?.method === 'POST' || (init?.method === 'GET' && target.searchParams.get('action') === 'fav'))) ||
                (init?.method === 'POST' && target.pathname.toLowerCase() === '/bbs/favlist.aspx'));
            const delivery = favoriteCommit
              ? favoriteDelivery
              : init?.method === 'POST' && draftRequest.method === 'POST'
                ? replyDelivery
                : undefined;
            return withRequestBeforeSend(
              observeReplyDelivery(actionFetcher, delivery, init?.method === 'GET' ? 'GET' : 'POST'),
              assertBeforeSend,
              delivery?.dispatchState
            )(input, init);
          },
          deleteReplyCommitFetcher: (input, init) =>
            withRequestBeforeSend(
              observeReplyDelivery(actionFetcher, replyDelivery, init?.method === 'POST' ? 'POST' : 'GET'),
              assertBeforeSend,
              replyDelivery?.dispatchState
            )(input, init),
          request: requestFactory(cookieRead.header)
        });
        if (result.status === 'unknown') {
          assertWritableTicket(ticket);
          if (!replyDelivery && !favoriteDelivery) notify(result.message);
          throw new HandledMutationError(result.message, 'failure', 'invalid_response');
        }
        markDiagnosticStage(trace, 'transport', { source: 'yaohuo', state: 'confirmed', serverConfirmed: true });
        assertWritableTicket(ticket, true);
        return result;
      } catch (error) {
        if (error instanceof HandledMutationError || canceledRequest(error)) throw error;
        if (isRawUnauthorized(error)) throw error;
        assertWritableTicket(ticket);
        const message = errorMessage(error);
        if (!replyDelivery && !favoriteDelivery) notify(message);
        throw new HandledMutationError(
          message,
          'failure',
          normalizeDiagnosticReason(error),
          false,
          Boolean(error && typeof error === 'object' && 'serverRejected' in error && error.serverRejected)
        );
      }
    },
    [assertReplyNotEnded, assertWritableTicket, authenticatedFetcher, notify]
  );

  const runLinuxDoRequest = useCallback(
    async (
      action: DiscourseAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      {
        interactionReceipt,
        beforeSend,
        dispatchState,
        replyDelivery,
        replyChangeTopicId,
        replyTopic,
        editedReply,
        signal,
        onUploadProgress
      }: LinuxDoRequestOptions = {}
    ) => {
      assertWritableTicket(ticket);
      beforeSend?.();
      const delivery: ReplyDelivery | undefined =
        replyDelivery ?? (interactionReceipt ? { dispatchState: { mayHaveSent: false } } : undefined);
      let missingReceipt = false;
      try {
        assertWritableTicket(ticket);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          beforeSend?.();
        };
        if (replyTopic) {
          const scope = replyTopic.privateMessageScope;
          if (scope && (scope.identityKey !== ticket.identityKey || scope.sessionEpoch !== ticket.sessionEpoch))
            throw new HandledMutationError('私信所属登录会话已变化', 'stale', 'stale');
          const options = {
            signal,
            fetcher: withRequestBeforeSend(authenticatedFetcher, assertBeforeSend),
            linuxDoAccess: { authenticated: true, identityKey: ticket.identityKey, userAgent: linuxDoUserAgent() },
            expectPrivateMessage: editedReply?.isPrivateMessage ?? replyTopic.isPrivateMessage
          };
          if (editedReply) await readLinuxDoReplyEditTarget(replyTopic.id, editedReply, options);
          else {
            const targetTopic = await readLinuxDoReplyTarget(replyTopic.id, options);
            if (action.type === 'reply' && replyTopic.isPrivateMessage !== true) {
              const targetCategoryId =
                targetTopic.category_id === undefined || targetTopic.category_id === null
                  ? replyTopic.categoryId
                  : String(targetTopic.category_id);
              const minPostLength = cachedLinuxDoCategoryMinPostLength(
                targetCategoryId,
                `authenticated:${ticket.sessionEpoch}`
              );
              if (minPostLength && action.content.trim().length < minPostLength) {
                const message = `此版块回复至少需要 ${minPostLength} 个字符`;
                notify(message);
                throw new HandledMutationError(message, 'blocked', 'not_ready');
              }
            }
          }
          assertBeforeSend();
        }
        const result = await runLinuxDoAction({
          fetcher: (input, init) =>
            withRequestBeforeSend(
              observeReplyDelivery(withDiagnosticFetcher(trace, authenticatedFetcher), delivery),
              assertBeforeSend,
              init?.method && init.method !== 'GET' ? (dispatchState ?? delivery?.dispatchState) : undefined
            )(input, init),
          request: buildDiscourseActionRequest(action),
          signal,
          onUploadProgress,
          userAgent: linuxDoUserAgent()
        });
        if (
          ['set-like', 'set-bookmark', 'vote'].includes(action.type) &&
          isRecord(result) &&
          (result.success === false || result.failed === true || (Array.isArray(result.errors) && result.errors.length))
        ) {
          assertWritableTicket(ticket);
          const message = discourseActionResponseMessage(result, '原站拒绝了这次操作');
          if (interactionReceipt) notify(message);
          throw new HandledMutationError(message, 'failure', 'site_notice', false, true);
        }
        if (interactionReceipt && !interactionReceipt.accepts(result, delivery?.status)) {
          missingReceipt = true;
          throw new Error('原站未确认这次操作');
        }
        const receipt = action.type === 'reply' ? discourseReplyReceipt(result, String(action.topicId)) : undefined;
        if (replyChangeTopicId && (action.type === 'edit-post' || action.type === 'delete-post')) {
          assertReplyChangeReceipt(
            discourseReplyChangeReceipt(result, {
              topicId: replyChangeTopicId,
              postId: action.postId,
              action: action.type
            })
          );
        }
        const serverConfirmed = receipt
          ? receipt.kind === 'confirmed' || receipt.kind === 'enqueued'
          : Boolean(interactionReceipt) ||
            !['toggle-reaction', 'set-like', 'create-boost', 'get-post'].includes(action.type);
        markDiagnosticStage(trace, 'transport', {
          source: 'linuxdo',
          state: serverConfirmed ? 'confirmed' : 'body-ready',
          ...(serverConfirmed ? { serverConfirmed: true } : {})
        });
        assertWritableTicket(ticket, action.type !== 'get-post' && (receipt ? serverConfirmed : true));
        return result ?? true;
      } catch (error) {
        if (signal?.aborted || canceledRequest(error)) throw new RequestCanceledError();
        if (error instanceof HandledMutationError || isConfirmedUploadRejection(error)) throw error;
        if (
          interactionReceipt &&
          delivery &&
          !(isRecord(error) && error.serverRejected === true) &&
          (missingReceipt || replyDeliveryIsUnconfirmed(delivery, error))
        ) {
          assertWritableTicket(ticket);
          setUnknownAction(interactionReceipt.key, true);
          if (isLinuxDoCloudflareError(error)) throw error;
          const message = '操作结果待核对。再次点击可读取原站状态。';
          notify(message);
          throw new HandledMutationError(message, 'failure', 'unconfirmed');
        }
        if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error) || isLinuxDoCloudflareError(error))
          throw error;
        const message = errorMessage(error);
        if (isLoginRequiredError(error)) {
          showLinuxDoVerification(message);
          throw new HandledMutationError(message, 'blocked', 'login_required');
        }
        if (!replyDelivery) notify(message);
        throw new HandledMutationError(
          message,
          'failure',
          normalizeDiagnosticReason(error),
          false,
          Boolean(error && typeof error === 'object' && 'serverRejected' in error && error.serverRejected)
        );
      }
    },
    [assertWritableTicket, authenticatedFetcher, linuxDoUserAgent, notify, setUnknownAction, showLinuxDoVerification]
  );

  const updateInteraction = useCallback(
    (actionTopic: TopicDetail, patch: Parameters<typeof applyInteractionToTopic>[1]) => {
      const { detailKey, replyKeys } = cacheKeys(actionTopic);
      const apply = (nextPatch: Parameters<typeof applyInteractionToTopic>[1]) => {
        queryClient.setQueryData<TopicDetail>(
          detailKey,
          (current) => applyInteractionToTopic(current || null, nextPatch) || current
        );
        replyKeys.forEach((repliesKey) =>
          updateReplyCache(queryClient, repliesKey, (replies) => applyInteractionToReplies(replies, nextPatch))
        );
      };
      apply(patch);
      return () => apply({ ...patch, mode: patch.mode === 'add' ? 'remove' : 'add' });
    },
    [cacheKeys, queryClient]
  );

  const settleNodeSeekInteraction = useCallback(
    async ({
      action,
      actionKey,
      request,
      trace,
      ticket,
      verifyOperation,
      verify
    }: {
      action: InteractionType | 'collection';
      actionKey: string;
      request: NodeSeekActionRequest;
      trace: DiagnosticTrace;
      ticket: WritableSessionTicket;
      verifyOperation: 'topic' | 'replies';
      verify: (ticket: WritableSessionTicket) => Promise<ReturnType<typeof nodeSeekInteractionReceipt>>;
    }) => {
      const checkKey = nodeSeekInteractionCheckKey(ticket.identityKey, actionKey);
      if (nodeSeekInteractionChecks.snapshot().has(checkKey)) {
        const plan = readGateway.getReadPlan('nodeseek', verifyOperation);
        if (
          plan.state !== 'ready' ||
          plan.lane !== 'authenticated' ||
          plan.cacheScope !== `authenticated:${ticket.sessionEpoch}`
        )
          throw new Error('登录状态暂时无法确认，请稍后核对');
        const confirmed = await verify(ticket);
        assertWritableTicket(ticket);
        if (!confirmed) throw new Error('原站仍未返回可核对的状态');
        nodeSeekInteractionChecks.set(checkKey, false);
        return { confirmed, checked: true };
      }
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      try {
        const data = await runNodeSeekRequest(request, trace, ticket, { dispatchState, notifyFailure: false });
        const confirmed = nodeSeekInteractionReceipt(data, action);
        if (!confirmed) throw new Error('NodeSeek 未确认本次操作');
        return { confirmed, checked: false };
      } catch (error) {
        if (replyDeliveryIsUnconfirmed({ dispatchState }, error)) {
          nodeSeekInteractionChecks.set(checkKey, true);
          if (isWritableSessionTicketCurrent(ticket)) notify('结果待核对。再次点击此操作可读取原站状态。');
          throw new HandledMutationError('结果待核对', 'failure', 'unconfirmed');
        }
        if (error instanceof HandledMutationError && isWritableSessionTicketCurrent(ticket)) notify(error.message);
        throw error;
      }
    },
    [assertWritableTicket, isWritableSessionTicketCurrent, notify, readGateway, runNodeSeekRequest]
  );

  type PostPatch = DiscourseInteractionPatch | ((post: Reply | TopicDetail) => DiscourseInteractionPatch);
  const patchLinuxDoPost = useCallback(
    (postId: number, patch: PostPatch, keys: Pick<MutationVariables, 'detailKey' | 'replyKeys'>) => {
      const update = <T extends Reply | TopicDetail>(post: T) =>
        post.commentId === postId ? { ...post, ...(typeof patch === 'function' ? patch(post) : patch) } : post;
      queryClient.setQueryData<TopicDetail>(keys.detailKey, (current) =>
        current
          ? {
              ...update(current),
              replies: current.replies.map(update)
            }
          : current
      );
      keys.replyKeys.forEach((key) => updateReplyCache(queryClient, key, (replies) => replies.map(update)));
    },
    [queryClient]
  );
  const linuxDoInteractionConfigQuery = useMemo(
    () => ({
      queryKey: forumQueryKeys.interactionConfig(sessionEpochs.linuxdo),
      staleTime: 5 * 60_000,
      queryFn: ({ signal }: { signal: AbortSignal }) => readGateway.getLinuxDoInteractionConfig({ signal })
    }),
    [readGateway, sessionEpochs.linuxdo]
  );
  const verifyLinuxDoInteractionConfig = useCallback(
    (message: string, isCurrent = captureConfirmation()) => {
      if (!isCurrent()) return false;
      showLinuxDoVerification(message, {
        queryKey: linuxDoInteractionConfigQuery.queryKey,
        explicit: true,
        isCurrent,
        resume: async (signal) => {
          const result = await resumeExactQuery(queryClient, linuxDoInteractionConfigQuery, isCurrent, signal);
          if (result.kind === 'failed') return sourceReadRecoveryOutcome('linuxdo', result.error);
          return result.kind === 'success' ? 'completed' : 'stale';
        }
      });
      return true;
    },
    [captureConfirmation, linuxDoInteractionConfigQuery, queryClient, showLinuxDoVerification]
  );
  const loadLinuxDoInteractionConfig = useCallback(
    async (ownsAction: () => boolean) => {
      try {
        return await queryClient.fetchQuery(linuxDoInteractionConfigQuery);
      } catch (error) {
        if (!isLinuxDoCloudflareError(error)) throw error;
        const message = errorMessage(error);
        if (!verifyLinuxDoInteractionConfig(message, () => ownsAction() && isRouteFocused?.() !== false))
          throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        throw new HandledMutationError(message, 'blocked', 'verification_required');
      }
    },
    [isRouteFocused, linuxDoInteractionConfigQuery, queryClient, verifyLinuxDoInteractionConfig]
  );
  const interactionReadsRef = useRef(new Map<number, { controller: AbortController; promise: Promise<boolean> }>());
  const getLinuxDoPost = useCallback(
    (postId: number) => {
      const view = policyContentRef.current;
      if (!view.topicDetail || view.topicDetail.source !== 'linuxdo') return null;
      const keys = cacheKeys(view.topicDetail);
      const cachedOpening = queryClient.getQueryData<TopicDetail>(keys.detailKey);
      const cachedReplies = queryClient.getQueryData<ReplyCache>(keys.repliesKey);
      const opening = cachedOpening || view.topicDetail;
      const target =
        opening.commentId === postId
          ? opening
          : cachedReplies?.pages.flatMap((page) => page.items).find((reply) => reply.commentId === postId) ||
            cachedOpening?.replies.find((reply) => reply.commentId === postId) ||
            (!cachedOpening && !cachedReplies
              ? view.topicReplies.find((reply) => reply.commentId === postId)
              : undefined);
      return target ? { opening, target } : null;
    },
    [cacheKeys, policyContentRef, queryClient]
  );
  useLayoutEffect(
    () => () => {
      interactionReadsRef.current.forEach(({ controller }) => controller.abort());
      interactionReadsRef.current.clear();
    },
    [active, policyScope]
  );
  const recheckLinuxDoPost = useCallback(
    async (postId: number, suppliedTicket?: WritableSessionTicket, parentTrace?: DiagnosticTrace) => {
      const pending = interactionReadsRef.current.get(postId);
      if (pending) return pending.promise;
      const { opening, target } = getLinuxDoPost(postId) || {};
      const trace = beginDiagnosticTrace('topic', 'interaction-reconcile', {
        source: 'linuxdo',
        parentTraceId: parentTrace?.traceId,
        ...(opening ? { topicRef: diagnosticRef('topic', topicKey(opening)) } : {})
      });
      if (!opening || opening.source !== 'linuxdo' || !target) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'missing_target' });
        return false;
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action: 'like' });
      if (!suppliedTicket && pendingActionReservationsRef.current.has(`${opening.source}:${opening.id}:${actionKey}`)) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'busy' });
        return false;
      }
      const floor = opening.commentId === postId ? 1 : 'floor' in target ? target.floor : undefined;
      if (!floor) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'missing_target' });
        return false;
      }
      const controller = new AbortController();
      const scope = policyScopeRef.current;
      const ownsRoute = captureConfirmation();
      const promise = (async () => {
        let ticket = suppliedTicket;
        try {
          ticket ??= await ensureWritableSession('linuxdo');
          if (!activeRef.current || scope !== policyScopeRef.current || controller.signal.aborted)
            throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
          assertWritableTicket(ticket);
          const reply = await readGateway.getReply(
            {
              source: 'linuxdo',
              id: opening.id,
              floor,
              signal: controller.signal
            },
            { trace }
          );
          if (
            !activeRef.current ||
            scope !== policyScopeRef.current ||
            controller.signal.aborted ||
            reply.commentId !== postId
          ) {
            finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : 'stale', {
              source: 'linuxdo',
              floor,
              reason: controller.signal.aborted ? 'canceled' : 'stale',
              isTargetMatch: reply.commentId === postId
            });
            return false;
          }
          assertWritableTicket(ticket);
          patchLinuxDoPost(
            postId,
            {
              currentUserReaction: reply.currentUserReaction,
              reactionSummary: reply.reactionSummary,
              likeCount: reply.likeCount,
              liked: reply.liked,
              canLike: reply.canLike,
              siteExtension: reply.siteExtension
            },
            cacheKeys(opening, ticket)
          );
          finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', floor, state: 'confirmed', localApplied: true });
          return true;
        } catch (error) {
          if (!suppliedTicket && !controller.signal.aborted && isLinuxDoCloudflareError(error))
            reportAccountError(error, ticket, trace, ownsRoute);
          const failure = mutationFailure(error);
          finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : failure.outcome, {
            source: 'linuxdo',
            floor,
            reason: controller.signal.aborted ? 'canceled' : failure.reason
          });
          return false;
        } finally {
          if (interactionReadsRef.current.get(postId)?.controller === controller)
            interactionReadsRef.current.delete(postId);
        }
      })();
      interactionReadsRef.current.set(postId, { controller, promise });
      return promise;
    },
    [
      activeRef,
      assertWritableTicket,
      cacheKeys,
      captureConfirmation,
      ensureWritableSession,
      getLinuxDoPost,
      patchLinuxDoPost,
      policyContentRef,
      policyScopeRef,
      readGateway,
      reportAccountError
    ]
  );

  const mutateLinuxDoPost = useCallback(
    async (
      postId: number,
      intent:
        | { kind: 'reaction'; reactionId?: string }
        | { kind: 'create-boost'; content: string }
        | { kind: 'delete-boost'; boostId: number },
      confirmation?: () => boolean
    ) => {
      if (confirmation?.() === false) return false;
      const { opening, target } = getLinuxDoPost(postId) || {};
      if (!opening || opening.source !== 'linuxdo' || !target || ('systemAction' in target && target.systemAction))
        return false;
      if (target.siteExtension?.interactionUnconfirmed) {
        const reconciled = await recheckLinuxDoPost(postId);
        notify(reconciled ? '已核对最新状态，请重新选择操作' : '互动结果尚未确认，请稍后刷新核对');
        return false;
      }
      const isReaction = intent.kind === 'reaction';
      const boost =
        intent.kind === 'delete-boost'
          ? target.siteExtension?.boosts?.find((item) => item.id === intent.boostId)
          : undefined;
      const action = isReaction ? 'like' : 'boost';
      const objectAllowed = isReaction
        ? !opening.archived && canToggleDiscourseLike(target)
        : intent.kind === 'create-boost'
          ? target.siteExtension?.canBoost === true
          : boost?.canDelete === true;
      const trace = beginDiagnosticTrace('topic', 'interaction', {
        source: 'linuxdo',
        action: isReaction ? 'like' : 'boost',
        requestType: intent.kind === 'reaction' ? 'interaction' : intent.kind,
        topicRef: diagnosticRef('topic', topicKey(opening)),
        floor: opening.commentId === postId ? 1 : 'floor' in target ? target.floor : undefined
      });
      const scope = policyScopeRef.current;
      const isCurrent = () => activeRef.current && scope === policyScopeRef.current && confirmation?.() !== false;
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      const success = await executeMutation(opening, {
        actionKey: topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action }),
        busy: false,
        decision: { action, objectAllowed, target, targetPresent: true },
        trace,
        isCurrent,
        task: async (ticket) => {
          let resultPatch: PostPatch;

          interactionReadsRef.current.get(postId)?.controller.abort();
          interactionReadsRef.current.delete(postId);
          let request: DiscourseAction;
          let rollback: DiscourseInteractionPatch | undefined;
          const keys = cacheKeys(opening, ticket);
          const ownsCache = () => scope === policyScopeRef.current && currentWritableTicket(ticket);
          const ownsConfigRead = () => isCurrent() && currentWritableTicket(ticket);
          if (intent.kind === 'reaction') {
            const config = await loadLinuxDoInteractionConfig(ownsConfigRead);
            assertWritableTicket(ticket);
            if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
            const latest = getLinuxDoPost(postId)?.target;
            if (!latest || latest.siteExtension?.interactionUnconfirmed || !canToggleDiscourseLike(latest))
              throw new HandledMutationError('当前内容不允许此操作', 'blocked', 'permission_denied');
            const previous =
              latest.currentUserReaction?.id ??
              (latest.currentUserReaction === undefined && latest.liked ? config.reactionForLike : null);
            const id = intent.reactionId || previous || config.reactionForLike;
            if (config.reactionsEnabled && id !== previous && !config.enabledReactions.includes(id))
              throw new Error('当前站点不支持这个反应');
            if (!config.reactionsEnabled && intent.reactionId && id !== config.reactionForLike)
              throw new Error('当前站点未启用表情反应');
            request = config.reactionsEnabled
              ? { type: 'toggle-reaction', postId, reactionId: id }
              : { type: 'set-like', postId, active: !latest.liked };
            markDiagnosticStage(trace, 'guard', {
              source: 'linuxdo',
              requestType: request.type,
              isReactionsEnabled: config.reactionsEnabled,
              itemCount: config.enabledReactions.length
            });
            rollback = {
              currentUserReaction: latest.currentUserReaction,
              reactionSummary: latest.reactionSummary,
              likeCount: latest.likeCount,
              liked: latest.liked
            };
            patchLinuxDoPost(postId, discourseReactionPreview(latest, id, config.reactionForLike), keys);
            markDiagnosticStage(trace, 'apply', {
              source: 'linuxdo',
              requestType: request.type,
              state: 'optimistic',
              localApplied: true,
              mode: id === previous ? 'remove' : 'add'
            });
          } else if (intent.kind === 'create-boost') {
            const [config, emojis] = await Promise.all([
              loadLinuxDoInteractionConfig(ownsConfigRead),
              readGateway.getEmojiUrls({ source: 'linuxdo' })
            ]);
            assertWritableTicket(ticket);
            if (!config.boostsEnabled || !discourseBoostStats(intent.content, Object.keys(emojis)).valid)
              throw new Error('加电最多 16 个字符、5 个表情，请检查内容');
            request = { type: 'create-boost', postId, content: intent.content };
          } else request = { type: 'delete-boost', boostId: intent.boostId };
          markDiagnosticStage(trace, 'guard', {
            source: 'linuxdo',
            requestType: request.type,
            state: 'ready',
            ...(intent.kind === 'create-boost' ? { contentLength: intent.content.length } : {})
          });
          const checkTarget = () => {
            if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
            const current = getLinuxDoPost(postId)?.target;
            if (
              !current ||
              current.siteExtension?.interactionUnconfirmed ||
              policyContentRef.current.topicDetail?.archived ||
              ('systemAction' in current && current.systemAction) ||
              (intent.kind === 'reaction' && !canToggleDiscourseLike(current)) ||
              (intent.kind === 'delete-boost' &&
                !current.siteExtension?.boosts?.some((item) => item.id === intent.boostId && item.canDelete)) ||
              (intent.kind === 'create-boost' && current.siteExtension?.canBoost !== true)
            )
              throw new HandledMutationError('当前内容不允许此操作', 'blocked', 'permission_denied');
          };
          try {
            const delivery: ReplyDelivery = { dispatchState };
            const result = await runLinuxDoRequest(request, trace, ticket, {
              beforeSend: checkTarget,
              dispatchState,
              ...(request.type === 'set-like' ? { replyDelivery: delivery } : {})
            });
            if (request.type === 'set-like') {
              const receipt = discourseLikeReceipt(result, postId, request.active, delivery.status);
              if (!receipt) throw new Error('点赞返回内容不完整');
              resultPatch = receipt;
            } else if (intent.kind === 'reaction') {
              const fields = discoursePostFields(result);
              if (
                !fields ||
                fields.commentId !== postId ||
                (request.type === 'toggle-reaction' && !('currentUserReaction' in fields))
              )
                throw new Error('表情反应返回内容不完整');
              resultPatch = {
                currentUserReaction: fields.currentUserReaction,
                reactionSummary: fields.reactionSummary || [],
                likeCount: fields.likeCount,
                liked: fields.liked,
                canLike: fields.canLike
              };
            } else if (intent.kind === 'create-boost') {
              const created = linuxDoBoostFromData(result);
              if (!created) throw new Error('加电返回内容不完整');
              resultPatch = (post) => {
                const extension = post.siteExtension;
                const boosts = extension?.boosts ?? [];
                const exists = boosts.some((item) => item.id === created.id);
                return {
                  siteExtension: {
                    ...extension,
                    boosts: exists
                      ? boosts.map((item) => (item.id === created.id ? created : item))
                      : [...boosts, created],
                    boostCount: (extension?.boostCount ?? boosts.length) + (exists ? 0 : 1),
                    canBoost: false
                  }
                };
              };
            } else
              resultPatch = (post) => {
                const extension = post.siteExtension;
                const boosts = extension?.boosts ?? [];
                const remaining = boosts.filter((item) => item.id !== intent.boostId);
                return {
                  siteExtension: {
                    ...extension,
                    boosts: remaining,
                    boostCount: Math.max(
                      0,
                      (extension?.boostCount ?? boosts.length) - (boosts.length - remaining.length)
                    ),
                    canBoost: false
                  }
                };
              };
            markDiagnosticStage(trace, 'parse', {
              source: 'linuxdo',
              requestType: request.type,
              state: 'confirmed',
              serverConfirmed: true
            });
            if (ownsCache()) patchLinuxDoPost(postId, resultPatch, keys);
            return {
              applyResult: () => {
                if (intent.kind === 'create-boost' && boostDraftsRef.current.get(postId) === intent.content) {
                  boostDraftsRef.current.delete(postId);
                  setBoostComposer((current) =>
                    current?.postId === postId && current.content === intent.content ? null : current
                  );
                }
              },
              afterSuccess:
                intent.kind === 'reaction'
                  ? undefined
                  : (variables) => recheckLinuxDoPost(postId, variables.ticket, trace),
              successMessage: (refreshed) =>
                refreshed === false
                  ? '操作已提交，请刷新核对最新状态'
                  : intent.kind === 'reaction'
                    ? '反应已更新'
                    : intent.kind === 'create-boost'
                      ? '加电已提交'
                      : '加电已删除'
            };
          } catch (error) {
            const rejected = error instanceof HandledMutationError && error.serverRejected;
            if (dispatchState.mayHaveSent && !rejected && !isRawUnauthorized(error) && ownsCache()) {
              patchLinuxDoPost(
                postId,
                (post) => ({ siteExtension: { ...post.siteExtension, interactionUnconfirmed: true } }),
                keys
              );
              if (isCurrent()) notify('互动结果尚未确认，请先核对，勿重复提交');
              markDiagnosticStage(trace, 'apply', {
                source: 'linuxdo',
                requestType: request.type,
                state: 'unconfirmed',
                didDispatch: true,
                serverConfirmed: false,
                reason: 'unconfirmed'
              });
            } else if (rollback && ownsCache()) {
              patchLinuxDoPost(postId, rollback, keys);
              markDiagnosticStage(trace, 'rollback', {
                source: 'linuxdo',
                requestType: request.type,
                state: 'local',
                localApplied: true,
                isServerRejected: rejected,
                reason: normalizeDiagnosticReason(error)
              });
            }
            throw error;
          }
        }
      });
      return success && isCurrent();
    },
    [
      activeRef,
      assertWritableTicket,
      cacheKeys,
      currentWritableTicket,
      executeMutation,
      getLinuxDoPost,
      loadLinuxDoInteractionConfig,
      notify,
      patchLinuxDoPost,
      policyContentRef,
      policyScopeRef,
      readGateway,
      recheckLinuxDoPost,
      runLinuxDoRequest
    ]
  );
  const reactToPost = useCallback(
    (postId: number, reactionId?: string) => mutateLinuxDoPost(postId, { kind: 'reaction', reactionId }),
    [mutateLinuxDoPost]
  );
  const openBoostComposer = useCallback((postId: number) => {
    setBoostComposer({ postId, content: boostDraftsRef.current.get(postId) || '' });
  }, []);
  const changeBoostContent = useCallback((content: string) => {
    setBoostComposer((current) => {
      if (!current) return current;
      boostDraftsRef.current.set(current.postId, content);
      return { ...current, content };
    });
  }, []);
  const closeBoostComposer = useCallback((postId?: number) => {
    setBoostComposer((current) => (postId === undefined || current?.postId === postId ? null : current));
  }, []);
  const submitBoost = useCallback(
    () =>
      boostComposer
        ? mutateLinuxDoPost(boostComposer.postId, { kind: 'create-boost', content: boostComposer.content })
        : Promise.resolve(false),
    [boostComposer, mutateLinuxDoPost]
  );
  const deleteBoost = useCallback(
    (postId: number, boostId: number) => {
      const isCurrent = captureConfirmation();
      confirmTopicAction('删除加电？', '确认删除这条加电内容？', '删除', () => {
        void mutateLinuxDoPost(postId, { kind: 'delete-boost', boostId }, isCurrent);
      });
    },
    [captureConfirmation, mutateLinuxDoPost]
  );

  const replyDismissal = topicComposer.dismissal;
  const replyUpload = useRef<ReplyMediaUpload | null>(null);
  const [replyUploadProgress, setReplyUploadProgress] = useState<UploadProgressEvent>();
  const [replyFilePickerPending, setReplyFilePickerPending] = useState(false);
  const cancelReplyUpload = useCallback(() => replyUpload.current?.controller.abort(), []);
  useLayoutEffect(
    () => cancelReplyUpload,
    [cancelReplyUpload, replyComposerIntent, selectedTopic?.id, selectedTopic?.source]
  );
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused && replyUpload.current?.phase !== 'picking') cancelReplyUpload();
      }),
    [cancelReplyUpload]
  );
  useEffect(() => {
    const pickerOwnsFocus = replyUpload.current?.phase === 'picking' && isRouteFocused?.() !== false;
    if (!active && !pickerOwnsFocus) cancelReplyUpload();
  }, [active, cancelReplyUpload, isRouteFocused]);
  const replyUploadUncertain = useUploadReceiptLock(
    detail && isSessionSource(detail.source)
      ? forumWriteReceiptKeys.uploadUncertain(detail.source, {
          identityKey: siteSessionIdentityKey(siteSessionViewModels[detail.source]),
          sessionEpoch: sessionEpochs[detail.source],
          targetKey: topicReplyTargetKey(
            detail,
            replyComposerIntent.kind === 'edit' ? replyComposerIntent.target : null
          )
        })
      : null
  );
  const replyFiles = topicSession.state.replyFiles;
  const stagedFiles = useRef(replyFiles);
  useEffect(() => {
    if (selectedTopic?.source === 'yaohuo') reclaimOrphanedReplyFiles();
  }, [selectedTopic?.source]);
  useEffect(() => {
    const retained = new Set(replyFiles.map((file) => file.uri));
    const removed = stagedFiles.current.filter((file) => !retained.has(file.uri));
    if (removed.length) removeReplyAttachmentFiles(removed);
    stagedFiles.current = replyFiles;
  }, [replyFiles]);
  useEffect(
    () => () => {
      if (stagedFiles.current.length) removeReplyAttachmentFiles(stagedFiles.current);
    },
    []
  );
  const pickReplyFiles = useCallback(async () => {
    const intent = replyComposerIntentRef.current;
    if (
      !active ||
      actionBusy ||
      replyUpload.current ||
      replyDismissal.isClosing() ||
      intent.kind !== 'new' ||
      detail?.source !== 'yaohuo'
    )
      return;
    const maxFiles = YAOHUO_REPLY_FILE_LIMIT - replyFiles.length;
    if (maxFiles <= 0) {
      notify('妖火文件回复最多选择 9 个附件');
      return;
    }
    const controller = new AbortController();
    const operation: ReplyMediaUpload = { controller, phase: 'preparing' };
    replyUpload.current = operation;
    setReplyFilePickerPending(true);
    const copies: YaohuoReplyFile[] = [];
    let accepted = false;
    try {
      const ticket = await ensureWritableSession('yaohuo');
      const assertPickerOwner = () => {
        if (
          controller.signal.aborted ||
          !focusManager.isFocused() ||
          isRouteFocused?.() === false ||
          replyDismissal.isClosing() ||
          replyComposerIntentRef.current !== intent
        )
          throw new RequestCanceledError();
        assertWritableTicket(ticket);
      };
      assertPickerOwner();
      let selectionError = '';
      operation.phase = 'picking';
      await withPickedAttachmentCopies(
        {
          type: '*/*',
          signal: controller.signal,
          multiple: true,
          ...yaohuoFileBytePolicy,
          maxFiles,
          maxFilesMessage: '妖火文件回复最多选择 9 个附件'
        },
        async (result) => {
          operation.phase = 'preparing';
          if (result.canceled) return;
          if (result.assets.length > maxFiles) throw new Error('妖火文件回复最多选择 9 个附件');
          for (const asset of result.assets) {
            assertPickerOwner();
            try {
              copies.push(await stageReplyAttachmentFile(asset));
            } catch (error) {
              selectionError ||= errorMessage(error);
            }
          }
        }
      );
      assertPickerOwner();
      if (copies.length) {
        const next = [...stagedFiles.current, ...copies];
        accepted = topicComposer.changeFiles(next);
        if (accepted) stagedFiles.current = next;
      }
      if (selectionError) notify(selectionError);
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof RequestCanceledError)) notify(errorMessage(error));
    } finally {
      if (!accepted && copies.length) removeReplyAttachmentFiles(copies);
      if (replyUpload.current === operation) {
        replyUpload.current = null;
        setReplyFilePickerPending(false);
      }
    }
  }, [
    active,
    actionBusy,
    detail?.source,
    replyFiles,
    notify,
    ensureWritableSession,
    isRouteFocused,
    replyComposerIntentRef,
    assertWritableTicket,
    topicComposer,
    replyDismissal
  ]);

  const uploadReplyMediaMarkup = useCallback(
    async (kind: 'image' | 'video') => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('reply', 'image-upload', actionTopic ? { source: actionTopic.source } : {});
      const intent = replyComposerIntentRef.current;
      if (intent.kind === 'closed' || replyDismissal.isClosing()) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const editTarget = intent.kind === 'edit' ? intent.target : null;
      if (!actionTopic || (!editTarget && !canSubmitReplyToTopic(actionTopic))) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      if (
        !sourceSupportsTopicAction(actionTopic.source, 'upload') ||
        (kind === 'video' && actionTopic.source !== 'yaohuo')
      ) {
        notify('当前来源暂不支持所选媒体上传');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      if (replyUpload.current) {
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'busy' });
        return;
      }
      const controller = new AbortController();
      const operation: ReplyMediaUpload = { controller, phase: 'preparing' };
      replyUpload.current = operation;
      const signal = controller.signal;
      const isCurrent = () =>
        !signal.aborted &&
        !replyDismissal.isClosing() &&
        replyComposerIntentRef.current === intent &&
        isRouteFocused?.() !== false;
      const reportProgress = (progress: UploadProgressEvent) => {
        if (replyUpload.current === operation && !signal.aborted) setReplyUploadProgress(progress);
      };
      const actionTopicKey = topicKey(actionTopic);
      let uploadedMarkup = '';
      try {
        await executeMutation(actionTopic as TopicDetail, {
          actionKey: `${topicReplyActionKey(actionTopicKey)}:${kind}`,
          busy: true,
          decision: {
            action: 'upload',
            reply: editTarget ? topicReplies.find((reply) => reply.commentId === editTarget.commentId) : undefined,
            objectAllowed: Boolean(editTarget) || canSubmitReplyToTopic(actionTopic)
          },
          ...(editTarget ? { editTarget } : {}),
          trace,
          isCurrent,
          task: async (ticket) => {
            const dispatchState: RequestDispatchState = { mayHaveSent: false };
            const receiptKey = forumWriteReceiptKeys.uploadUncertain(ticket.source, {
              identityKey: ticket.identityKey,
              sessionEpoch: ticket.sessionEpoch,
              targetKey: topicReplyTargetKey(actionTopic, editTarget)
            });
            const bed = queryClient.getQueryData(receiptKey)
              ? await confirmUploadRetry(actionTopic.source === 'yaohuo' && kind === 'image', signal)
              : 'auto';
            if (!bed) throw new HandledMutationError('已取消上传', 'canceled', 'canceled');
            if (signal.aborted) throw new RequestCanceledError();
            const editRepliesKey = editTarget ? cacheKeys(actionTopic as TopicDetail, ticket).repliesKey : null;
            const assertCurrentEditTarget = (serverConfirmed = false) => {
              if (
                !editTarget ||
                !editRepliesKey ||
                replyEditTargetIsCurrent(
                  editTarget,
                  ticket,
                  actionTopic.source,
                  actionTopic.id,
                  queryClient.getQueryData<ReplyCache>(editRepliesKey)
                )
              ) {
                return;
              }
              detachReplyEdit(editTarget);
              notify(STALE_REPLY_EDIT_MESSAGE);
              throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied', serverConfirmed);
            };
            assertWritableTicket(ticket);
            let nodeSeekApiKey: string | null = null;
            let nodeImageGeneration: number | undefined;
            if (isNodeSeekActionTopic(actionTopic)) {
              nodeSeekApiKey = await ensureNodeImageApiKey();
              if (!isCurrent()) throw new RequestCanceledError();
              assertWritableTicket(ticket);
              assertCurrentEditTarget();
              nodeImageGeneration = currentNodeImageApiKeyGeneration();
              if (!nodeSeekApiKey) {
                notify(NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE);
                throw new HandledMutationError(NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE, 'blocked', 'missing_credential');
              }
            }
            if (!isCurrent() || !focusManager.isFocused()) throw new RequestCanceledError();
            operation.phase = 'picking';
            return withPickedAttachmentCopies(
              {
                type: kind === 'video' ? 'video/*' : 'image/*',
                signal,
                maxFiles: 1,
                maxBytes: kind === 'video' ? MAX_YAOHUO_VIDEO_UPLOAD_BYTES : MAX_REPLY_IMAGE_UPLOAD_BYTES
              },
              async (picked) => {
                operation.phase = 'uploading';
                if (!isCurrent()) throw new RequestCanceledError();
                assertWritableTicket(ticket);
                if (!editTarget) assertReplyNotEnded();
                assertCurrentEditTarget();
                if (picked.canceled || !picked.assets?.[0]) {
                  throw new HandledMutationError('已取消选择', 'canceled', 'canceled');
                }
                const file =
                  kind === 'video'
                    ? normalizeYaohuoVideoAsset(picked.assets[0])
                    : normalizeReplyImageAsset(picked.assets[0]);
                let imageUrl = '';
                const markUncertain = (error?: unknown) => {
                  if (uploadOutcomeIsUnknown(dispatchState, error) && isWritableSessionTicketCurrent(ticket))
                    queryClient.setQueryData(receiptKey, true);
                };
                signal.addEventListener('abort', markUncertain, { once: true });
                const assertUploadOwner = () => {
                  if (!isCurrent() || !focusManager.isFocused()) throw new RequestCanceledError();
                  assertWritableTicket(ticket);
                  assertCurrentEditTarget();
                  if (!editTarget) assertReplyNotEnded();
                };
                try {
                  if (kind === 'video' && !(await confirmVideoCompatibility(file.name, signal)))
                    throw new HandledMutationError('已取消上传', 'canceled', 'canceled');
                  assertUploadOwner();
                  if (isDiscourseSource(actionTopic.source)) {
                    reportProgress({ phase: 'preparing', indeterminate: true });
                    const rules = await loadLinuxDoUploadRules({
                      fetcher: withRequestBeforeSend(
                        withDiagnosticFetcher(trace, authenticatedFetcher),
                        assertUploadOwner
                      ),
                      userAgent: linuxDoUserAgent(),
                      expectedIdentityKey: ticket.identityKey,
                      sessionEpoch: ticket.sessionEpoch,
                      signal
                    });
                    assertUploadOwner();
                    const prepared = await prepareLinuxDoUploadImage(file, rules, signal);
                    try {
                      validateUploadArtifact(prepared.file, rules.maxImageBytes, rules);
                      const result = await runLinuxDoRequest(
                        {
                          type: 'upload',
                          file: prepared.file,
                          privateMessage: editTarget?.isPrivateMessage ?? actionTopic.isPrivateMessage
                        },
                        trace,
                        ticket,
                        {
                          replyTopic: actionTopic,
                          ...(editTarget ? { editedReply: editTarget } : {}),
                          beforeSend: assertUploadOwner,
                          signal,
                          dispatchState,
                          onUploadProgress: reportProgress
                        }
                      );
                      imageUrl = discourseImageUrlFromUploadResponse(result, LINUXDO_BASE_URL, 'linux.do');
                    } finally {
                      prepared.cleanup();
                    }
                  } else if (isYaohuoActionTopic(actionTopic)) {
                    const upload = kind === 'video' ? uploadYaohuoVideo : uploadYaohuoReplyImage;
                    imageUrl = await upload({
                      fetcher: (input, init) =>
                        withRequestBeforeSend(
                          withDiagnosticFetcher(trace, fetcher),
                          assertUploadOwner,
                          init?.method === 'POST' ? dispatchState : undefined
                        )(input, init),
                      file,
                      bed,
                      signal,
                      onProgress: reportProgress
                    });
                  } else if (isNodeSeekActionTopic(actionTopic)) {
                    imageUrl = await uploadNodeSeekReplyImageWithApiKey({
                      ensureApiKey: async () => nodeSeekApiKey,
                      fetcher: withRequestBeforeSend(
                        withDiagnosticFetcher(trace, authenticatedFetcher),
                        () => {
                          assertUploadOwner();
                          if (nodeImageGeneration !== currentNodeImageApiKeyGeneration()) {
                            throw new HandledMutationError('NodeImage 凭据已变化', 'stale', 'stale');
                          }
                        },
                        dispatchState
                      ),
                      file,
                      signal,
                      onProgress: reportProgress
                    });
                    if (nodeImageGeneration !== currentNodeImageApiKeyGeneration()) {
                      throw new HandledMutationError('NodeImage 凭据已变化', 'stale', 'stale', true);
                    }
                  }
                  if (!isCurrent()) {
                    if (!signal.aborted && imageUrl) markUncertain();
                    throw new RequestCanceledError();
                  }
                  assertWritableTicket(ticket, Boolean(imageUrl));
                  assertCurrentEditTarget(Boolean(imageUrl));
                  if (!imageUrl) throw Object.assign(new Error('图片上传结果不正确'), { reason: 'invalid_response' });
                  return {
                    applyResult: () => {
                      uploadedMarkup =
                        kind === 'video'
                          ? `[movie]${imageUrl}[/movie]`
                          : replyImageMarkupForSource(actionTopic.source, imageUrl, file.name);
                      if (queryClient.getQueryData(receiptKey)) queryClient.setQueryData(receiptKey, false);
                    },
                    successMessage: kind === 'video' ? '视频已上传' : '图片已插入'
                  };
                } catch (error) {
                  if (!signal.aborted && !imageUrl) markUncertain(error);
                  if (signal.aborted) throw new RequestCanceledError();
                  if (isNodeImageApiKeyExpiredError(error)) {
                    const message = errorMessage(error);
                    notify(message);
                    throw new HandledMutationError(message, 'blocked', 'missing_credential');
                  }
                  throw error;
                } finally {
                  signal.removeEventListener('abort', markUncertain);
                }
              }
            );
          }
        });
        return isCurrent() ? uploadedMarkup || undefined : undefined;
      } finally {
        if (!isCurrent()) controller.abort();
        if (replyUpload.current === operation) {
          replyUpload.current = null;
          setReplyUploadProgress(undefined);
        }
      }
    },
    [
      assertReplyNotEnded,
      cacheKeys,
      detachReplyEdit,
      ensureNodeImageApiKey,
      executeMutation,
      authenticatedFetcher,
      fetcher,
      linuxDoUserAgent,
      isWritableSessionTicketCurrent,
      isRouteFocused,
      notify,
      queryClient,
      replyComposerIntentRef,
      replyDismissal,
      runLinuxDoRequest,
      selectedTopic,
      topicDetail,
      topicReplies
    ]
  );

  const uploadReplyImageMarkup = useCallback(() => uploadReplyMediaMarkup('image'), [uploadReplyMediaMarkup]);
  const uploadReplyVideoMarkup = useCallback(() => uploadReplyMediaMarkup('video'), [uploadReplyMediaMarkup]);
  const loadReplyEmoji = useCallback(
    (category: string, signal?: AbortSignal) => loadYaohuoEmoji(category, fetcher, signal),
    [fetcher]
  );
  const searchReplyMentions = useCallback(
    async (query: string, signal?: AbortSignal) => {
      const ticket = await ensureWritableSession('yaohuo');
      const mentionFetcher =
        actionSource === 'yaohuo' ? authenticatedFetcher : rejectUnauthorizedResponse('yaohuo', fetcher);
      try {
        const result = await loadYaohuoMentions(
          query,
          withRequestBeforeSend(mentionFetcher, () => assertWritableTicket(ticket)),
          signal
        );
        assertWritableTicket(ticket);
        return result;
      } catch (error) {
        if (
          !signal?.aborted &&
          isRawUnauthorized(error) &&
          activeRef.current &&
          writableTicketCurrentRef.current(ticket)
        ) {
          onSessionExpired('yaohuo', ticket.sessionEpoch);
        }
        throw error;
      }
    },
    [
      actionSource,
      activeRef,
      assertWritableTicket,
      authenticatedFetcher,
      ensureWritableSession,
      fetcher,
      onSessionExpired,
      writableTicketCurrentRef
    ]
  );

  const uploadReplyImage = useCallback(async () => {
    const revision = topicComposer.getDraftRevision();
    const markup = await uploadReplyImageMarkup();
    if (markup) topicComposer.appendMarkup(markup, revision);
    return markup;
  }, [topicComposer, uploadReplyImageMarkup]);

  const interact = useCallback(
    async (type: InteractionType, commentId?: number) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'interaction', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        action: type
      });
      if (!actionTopic || !commentId) {
        notify('当前内容缺少评论 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const target = [topicDetail, ...topicReplies].find((item) => item?.commentId === commentId);
      if (isDiscourseSource(actionTopic.source)) {
        const actionKey = topicActionStateKey({ topicKey: topicKey(actionTopic), targetId: commentId, action: 'like' });
        const checking = needsActionCheck(actionKey);
        if (type !== 'like' || (!checking && !canToggleDiscourseLike(target))) {
          notify(type === 'like' ? '当前帖子不能点赞' : '当前来源暂不支持此操作');
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
          return;
        }
        const desired = !Boolean(target?.liked);
        const patch = {
          commentId,
          type: 'like' as const,
          mode: desired ? ('add' as const) : ('remove' as const),
          reactionId: 'heart'
        };
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: false,
          decision: {
            action: 'like',
            actionKey,
            interaction: 'like',
            objectAllowed: checking || canToggleDiscourseLike(target),
            target: target || undefined,
            targetPresent: Boolean(commentId)
          },
          trace,
          applyOptimistic: checking ? undefined : () => updateInteraction(actionTopic as TopicDetail, patch),

          task: async (ticket) => {
            if (checking) {
              const result = await runLinuxDoRequest({ type: 'get-post', postId: commentId }, trace, ticket);
              const post = discoursePostFields(result);
              if (
                !isRecord(result) ||
                String(result.topic_id) !== actionTopic.id ||
                post?.commentId !== commentId ||
                post.liked === undefined
              )
                throw new Error('原站仍未确认该帖子的点赞状态');
              return {
                applyResult: () => {
                  setUnknownAction(actionKey, false);
                  updateInteraction(actionTopic as TopicDetail, {
                    ...patch,
                    confirmed: { active: post.liked, count: post.likeCount }
                  });
                },
                successMessage: '已核对原站点赞状态'
              };
            }
            const result = await runLinuxDoRequest(
              {
                type: 'set-like',
                postId: commentId,
                active: desired
              },
              trace,
              ticket,
              {
                interactionReceipt: {
                  key: actionKey,
                  accepts: (body, status) => {
                    return Boolean(discourseLikeReceipt(body, commentId, desired, status));
                  }
                }
              }
            );
            const count = discoursePostFields(result)?.likeCount;
            return {
              applyResult: () => {
                void updateInteraction(
                  actionTopic as TopicDetail,
                  count === undefined
                    ? patch
                    : {
                        ...patch,
                        confirmed: { active: desired, count }
                      }
                );
              },
              successMessage: desired ? '点赞已提交' : '已取消点赞'
            };
          }
        });
        return;
      }
      if (!isNodeSeekActionTopic(actionTopic)) {
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(actionTopic), targetId: commentId, action: type });
      const patch = { commentId, type, mode: 'add' as const };
      const [activeField, countField] = nodeSeekInteractionFields[type];
      const checking = needsActionCheck(actionKey);
      await executeMutation(actionTopic as TopicDetail, {
        actionKey,
        busy: false,
        decision: {
          action: 'like',
          actionKey,
          alreadyComplete: !checking && target?.[activeField] === true,
          interaction: type,
          objectAllowed: checking || target?.canLike !== false,
          target: target || undefined,
          targetPresent: Boolean(commentId)
        },
        trace,
        applyOptimistic: checking
          ? undefined
          : () => {
              updateInteraction(actionTopic as TopicDetail, patch);
              return () =>
                updateInteraction(actionTopic as TopicDetail, {
                  ...patch,
                  confirmed: { active: target?.[activeField], count: target?.[countField] }
                });
            },

        task: async (ticket) => {
          const { confirmed, checked } = await settleNodeSeekInteraction({
            action: type,
            actionKey,
            request: buildNodeSeekInteractionRequest({ type, commentId, active: false }),
            trace,
            ticket,
            verifyOperation: commentId === (actionTopic as TopicDetail).commentId ? 'topic' : 'replies',
            verify: async ({ identityKey, sessionEpoch }) => {
              const nodeSeekVerification = { identityKey, sessionEpoch, commentId };
              const fresh =
                commentId === (actionTopic as TopicDetail).commentId
                  ? await readGateway.getTopic({ source: 'nodeseek', id: actionTopic.id, nodeSeekVerification })
                  : (
                      await readGateway.getReplies({
                        source: 'nodeseek',
                        id: actionTopic.id,
                        nodeSeekVerification,
                        order: 'oldest',
                        position: {
                          kind: 'target',
                          target: { commentId, floor: target && 'floor' in target ? target.floor : undefined }
                        }
                      })
                    ).items.find((reply) => reply.commentId === commentId);
              const active = fresh?.commentId === commentId ? fresh[activeField] : undefined;
              return typeof active === 'boolean' ? { active, count: fresh?.[countField] } : undefined;
            }
          });
          return {
            applyResult: () => {
              void updateInteraction(actionTopic as TopicDetail, { ...patch, confirmed });
            },
            successMessage: checked
              ? '已核对原站状态'
              : type === 'upvote'
                ? '点赞已提交'
                : type === 'like'
                  ? '加鸡腿请求已提交'
                  : '反对已提交'
          };
        }
      });
    },
    [
      executeMutation,
      notify,
      runLinuxDoRequest,
      readGateway,
      selectedTopic,
      settleNodeSeekInteraction,
      topicDetail,
      topicReplies,
      needsActionCheck,
      setUnknownAction,
      updateInteraction
    ]
  );

  const favoriteOnYaohuoSite = useCallback(async () => {
    const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
    const trace = beginDiagnosticTrace('topic', 'favorite', actionTopic ? { source: actionTopic.source } : {});
    if (!isYaohuoActionTopic(actionTopic)) {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }
    const actionDetail = actionTopic as TopicDetail;
    const actionKey = yaohuoFavoriteActionKey(topicKey(actionTopic));
    const checking = actionDetail.bookmarked === undefined || needsActionCheck(actionKey);
    const bookmarked = Boolean(actionDetail.bookmarked);
    if (bookmarked && !actionDetail.bookmarkId) {
      notify('当前收藏记录不完整，请刷新主题后再试。');
      finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
      return;
    }
    await executeMutation(actionDetail, {
      actionKey,
      busy: false,
      decision: { action: 'bookmark', targetPresent: !bookmarked || Boolean(actionDetail.bookmarkId) },
      trace,
      applyOptimistic: checking
        ? undefined
        : ({ detailKey }) => toggleBookmarkOptimistically(queryClient, detailKey, bookmarked, actionDetail),
      task: async (ticket) => {
        if (checking) {
          const current = await readGateway.getTopic({ source: 'yaohuo', id: actionTopic.id, topic: actionTopic });
          if (
            current.id !== actionTopic.id ||
            current.bookmarked === undefined ||
            (current.bookmarked && current.bookmarkId === undefined)
          )
            throw new Error('妖火仍未确认原站收藏状态');
          return {
            applyResult: ({ detailKey }) => {
              setUnknownAction(actionKey, false);
              updateBookmarkCache(queryClient, detailKey, current.bookmarked === true, current.bookmarkId);
            },
            successMessage: '已核对原站收藏状态'
          };
        }
        const categoryId = actionTopic.categoryId;
        if (!bookmarked && !categoryId) throw new Error('原站未确认妖火主题版块，请刷新后重试');
        const delivery: ReplyDelivery = { dispatchState: { mayHaveSent: false } };
        const result = await runYaohuoRequest(
          () =>
            bookmarked && actionDetail.bookmarkId
              ? buildYaohuoDeleteFavoriteRequest({ favoriteId: actionDetail.bookmarkId })
              : buildYaohuoFavoriteRequest({ topicId: actionTopic.id, classId: categoryId ?? '' }),
          trace,
          ticket,
          undefined,
          undefined,
          delivery
        )
          .then((receipt) => {
            if (!bookmarked && !receipt.favoriteId) throw new Error('妖火未确认收藏记录');
            return receipt;
          })
          .catch((error: unknown) => {
            if (replyDeliveryIsUnconfirmed(delivery, error)) {
              setUnknownAction(actionKey, true);
              if (isWritableSessionTicketCurrent(ticket)) notify('收藏结果待核对。再次点击可读取原站状态。');
              throw new HandledMutationError('收藏结果待核对', 'failure', 'unconfirmed');
            }
            if (error instanceof HandledMutationError && isWritableSessionTicketCurrent(ticket)) notify(error.message);
            throw error;
          });
        return {
          applyResult: ({ detailKey }) =>
            updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : result.favoriteId),
          successMessage: bookmarked ? '已取消收藏' : '收藏已提交'
        };
      }
    });
  }, [
    executeMutation,
    isWritableSessionTicketCurrent,
    notify,
    queryClient,
    readGateway,
    runYaohuoRequest,
    selectedTopic,
    setUnknownAction,
    topicDetail,
    needsActionCheck
  ]);

  const collectOnNodeSeekSite = useCallback(async () => {
    const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
    const trace = beginDiagnosticTrace('topic', 'collection', actionTopic ? { source: actionTopic.source } : {});
    if (!isNodeSeekActionTopic(actionTopic)) {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }
    const actionDetail = actionTopic as TopicDetail;
    const collected = Boolean(actionDetail.collected);
    const patch = (detailKey: QueryKey, update: Parameters<typeof applyNodeSeekCollectionToTopic>[1]) => {
      queryClient.setQueryData<TopicDetail>(
        detailKey,
        (current) => applyNodeSeekCollectionToTopic(current || null, update) || current
      );
    };
    const actionKey = topicActionStateKey({
      topicKey: topicKey(actionTopic),
      targetId: actionTopic.id,
      action: 'collection'
    });
    const checking = needsActionCheck(actionKey);
    await executeMutation(actionDetail, {
      actionKey,
      busy: false,
      decision: { action: 'bookmark' },
      trace,
      applyOptimistic: checking
        ? undefined
        : ({ detailKey }) => {
            patch(detailKey, { collected: !collected });
            return () => patch(detailKey, { collected: actionDetail.collected, count: actionDetail.collectionCount });
          },
      task: async (ticket) => {
        const { confirmed, checked } = await settleNodeSeekInteraction({
          action: 'collection',
          actionKey,
          request: buildNodeSeekCollectionRequest({ postId: actionTopic.id, collected }),
          trace,
          ticket,
          verifyOperation: 'topic',
          verify: async ({ identityKey, sessionEpoch }) => {
            const fresh = await readGateway.getTopic({
              source: 'nodeseek',
              id: actionTopic.id,
              nodeSeekVerification: { identityKey, sessionEpoch }
            });
            return fresh.id === actionTopic.id && typeof fresh.collected === 'boolean'
              ? { active: fresh.collected, count: fresh.collectionCount }
              : undefined;
          }
        });
        return {
          applyResult: ({ detailKey }) => patch(detailKey, { collected: confirmed.active, count: confirmed.count }),
          successMessage: checked ? '已核对原站收藏状态' : confirmed.active ? '收藏已提交' : '已取消收藏'
        };
      }
    });
  }, [
    executeMutation,
    queryClient,
    readGateway,
    selectedTopic,
    settleNodeSeekInteraction,
    topicDetail,
    needsActionCheck
  ]);

  const bookmarkOnDiscourseSite = useCallback(async () => {
    const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
    const trace = beginDiagnosticTrace('topic', 'bookmark', actionTopic ? { source: actionTopic.source } : {});
    if (!actionTopic || !isDiscourseSource(actionTopic.source)) {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }
    const actionDetail = actionTopic as TopicDetail;
    const bookmarked = Boolean(actionDetail.bookmarked);
    const actionKey = topicActionStateKey({
      topicKey: topicKey(actionTopic),
      targetId: actionTopic.id,
      action: 'bookmark'
    });
    const checking =
      needsActionCheck(actionKey) || actionDetail.bookmarked === undefined || (bookmarked && !actionDetail.bookmarkId);
    await executeMutation(actionDetail, {
      actionKey,
      busy: false,
      decision: { action: 'bookmark', targetPresent: checking || !bookmarked || Boolean(actionDetail.bookmarkId) },
      trace,
      applyOptimistic: checking
        ? undefined
        : ({ detailKey }) => toggleBookmarkOptimistically(queryClient, detailKey, bookmarked, actionDetail),
      task: async (ticket) => {
        if (checking) {
          const plan = readGateway.getReadPlan(actionTopic.source, 'topic');
          if (plan.state !== 'ready' || plan.lane !== 'authenticated')
            throw new Error('登录状态暂时无法确认，请稍后核对');
          const current = await readGateway.getTopic({
            source: actionTopic.source,
            id: actionTopic.id,
            topic: actionTopic
          });
          if (
            current.source !== actionTopic.source ||
            current.id !== actionTopic.id ||
            current.bookmarked === undefined ||
            (current.bookmarked && current.bookmarkId === undefined)
          ) {
            throw new Error('当前收藏记录不完整，请稍后刷新主题后再试。');
          }
          return {
            applyResult: ({ detailKey }) => {
              updateBookmarkCache(queryClient, detailKey, current.bookmarked === true, current.bookmarkId);
              setUnknownAction(actionKey, false);
            },
            successMessage: '已核对原站收藏状态'
          };
        }
        const result = await runLinuxDoRequest(
          {
            type: 'set-bookmark',
            targetId: actionTopic.id,
            targetType: 'Topic',
            active: !bookmarked,
            bookmarkId: actionDetail.bookmarkId
          },
          trace,
          ticket,
          {
            interactionReceipt: {
              key: actionKey,
              accepts: (body) =>
                bookmarked
                  ? isRecord(body) && (body.success === 'OK' || body.success === true)
                  : discourseBookmarkIdFromActionResult(body) !== undefined
            }
          }
        );
        return {
          applyResult: ({ detailKey }) =>
            updateBookmarkCache(
              queryClient,
              detailKey,
              !bookmarked,
              bookmarked ? undefined : discourseBookmarkIdFromActionResult(result)
            ),
          successMessage: bookmarked ? '已取消收藏' : '收藏已提交'
        };
      }
    });
  }, [
    executeMutation,
    needsActionCheck,
    queryClient,
    readGateway,
    runLinuxDoRequest,
    selectedTopic,
    setUnknownAction,
    topicDetail
  ]);

  const runStardustRead = useCallback(
    async <Result>(
      read: (transport: Fetcher) => Promise<Result>,
      partial: (result: Result) => boolean,
      signal?: AbortSignal
    ) => {
      const trace = beginDiagnosticTrace('topic', 'stardust-status', { source: 'nodeseek' });
      const assertCurrent = () => {
        if (
          !stardustReadScope ||
          stardustScopeRef.current !== stardustReadScope ||
          signal?.aborted ||
          isRouteFocused?.() === false
        )
          throw new RequestCanceledError();
      };
      try {
        assertCurrent();
        const result = await read(
          withRequestBeforeSend(withDiagnosticFetcher(trace, authenticatedFetcher), assertCurrent)
        );
        assertCurrent();
        finishDiagnosticTrace(trace, partial(result) ? 'partial' : 'success', { source: 'nodeseek' });
        return result;
      } catch (error) {
        finishDiagnosticTrace(
          trace,
          signal?.aborted || error instanceof RequestCanceledError ? 'canceled' : 'failure',
          {
            source: 'nodeseek',
            reason: normalizeDiagnosticReason(error)
          }
        );
        throw error;
      }
    },
    [authenticatedFetcher, isRouteFocused, stardustReadScope, stardustScopeRef]
  );

  const loadNodeSeekStardustStatus = useCallback(
    (receive: NodeSeekStardustReceive, signal?: AbortSignal) =>
      runStardustRead(
        (transport) =>
          fetchNodeSeekStardustStatus({
            currentMemberId: nodeSeekUserId ? String(nodeSeekUserId) : undefined,
            fetcher: transport,
            receive,
            signal,
            userAgent: getNodeSeekUserAgent()
          }),
        (status) => Boolean(status.partial),
        signal
      ),
    [getNodeSeekUserAgent, nodeSeekUserId, runStardustRead]
  );

  const loadNodeSeekStardustPaymentPage = useCallback(
    (receive: NodeSeekStardustReceive, beforeId: number | undefined, signal: AbortSignal) =>
      runStardustRead(
        (transport) =>
          fetchNodeSeekStardustPaymentPage({
            beforeId,
            fetcher: transport,
            receive,
            signal,
            userAgent: getNodeSeekUserAgent()
          }),
        (page) => page.continuation.kind !== 'end',
        signal
      ),
    [getNodeSeekUserAgent, runStardustRead]
  );

  const payNodeSeekStardust = useCallback(
    async (receive: NodeSeekStardustReceive): Promise<'submitted' | 'canceled' | 'failed' | 'unknown'> => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'stardust-payment', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (!isNodeSeekActionTopic(actionTopic)) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        notify('当前主题不支持 Stardust');
        return 'failed';
      }
      let sendRequest: NodeSeekActionRequest;
      try {
        sendRequest = buildNodeSeekStardustSendRequest({ receive });
      } catch (error) {
        const message = errorMessage(error);
        finishDiagnosticTrace(trace, 'failure', { source: 'nodeseek', reason: 'invalid_request' });
        notify(message);
        return 'failed';
      }
      let outcome: 'submitted' | 'canceled' | 'failed' | 'unknown' = 'failed';
      const ownsConfirmation = captureConfirmation();
      const beforeSend = () => {
        if (ownsConfirmation()) return;
        outcome = 'canceled';
        throw new HandledMutationError('已取消付款', 'canceled', 'canceled');
      };
      await executeMutation(actionTopic as TopicDetail, {
        actionKey: 'stardust-payment',
        busy: true,
        decision: { action: 'pay' },
        trace,
        task: async (ticket) => {
          const prepareResult = await runNodeSeekRequest(
            buildNodeSeekStardustPrepareRequest({ receiverId: receive.receiverMemberId }),
            trace,
            ticket,
            { beforeSend }
          );
          beforeSend();
          let receiverName: string;
          try {
            receiverName = nodeSeekStardustReceiverName(prepareResult);
          } catch (error) {
            const message = errorMessage(error);
            notify(message);
            throw new HandledMutationError(message, 'failure', 'invalid_response', false, true);
          }
          if (!(await confirmNodeSeekStardustPayment(receive, receiverName))) {
            outcome = 'canceled';
            throw new HandledMutationError('已取消付款', 'canceled', 'canceled');
          }
          beforeSend();
          const dispatchState: RequestDispatchState = { mayHaveSent: false };
          try {
            const sendResult = await runNodeSeekRequest(sendRequest, trace, ticket, {
              beforeSend,
              dispatchState,
              notifyFailure: false
            });
            if (!isConfirmedNodeSeekAction(sendResult)) {
              throw new Error('NodeSeek 返回内容格式不正确');
            }
          } catch (error) {
            if (isRawUnauthorized(error)) throw error;
            if (error instanceof HandledMutationError && error.outcome === 'canceled') throw error;
            if (error instanceof HandledMutationError && error.serverConfirmed) {
              outcome = 'submitted';
              throw error;
            }
            if (!dispatchState.mayHaveSent || (error instanceof HandledMutationError && error.serverRejected)) {
              if (!(error instanceof HandledMutationError) || error.outcome === 'failure') notify(errorMessage(error));
              throw error;
            }
            outcome = 'unknown';
            const message = '付款结果未知，请勿直接重发；请先在原站确认付款记录';
            notify(message);
            throw new HandledMutationError(message, 'failure', 'invalid_response');
          }
          outcome = 'submitted';
          return { successMessage: '付款已由 NodeSeek 确认' };
        }
      });
      return outcome;
    },
    [captureConfirmation, executeMutation, notify, runNodeSeekRequest, selectedTopic, topicDetail]
  );

  const resolveLinuxDoUpload = useCallback(
    async (shortUrl: string) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (actionTopic?.source !== 'linuxdo') throw new Error('当前入口不支持图片地址解析');
      const trace = beginDiagnosticTrace('reply', 'image-load', { source: 'linuxdo' });
      const ownsRoute = captureConfirmation();
      let ticket: WritableSessionTicket | undefined;
      try {
        ticket = await ensureWritableSession('linuxdo');
        const requestTicket = ticket;
        assertWritableTicket(ticket);
        const url = await fetchLinuxDoUploadUrl({
          shortUrl,
          userAgent: linuxDoUserAgent(),
          fetcher: withFetchGuard(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
            assertWritableTicket(requestTicket)
          )
        });
        assertWritableTicket(ticket);
        finishDiagnosticTrace(trace, 'success');
        return url;
      } catch (error) {
        reportAccountError(error, ticket, trace, ownsRoute);
        finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        throw error;
      }
    },
    [
      topicDetail,
      selectedTopic,
      ensureWritableSession,
      assertWritableTicket,
      authenticatedFetcher,
      captureConfirmation,
      linuxDoUserAgent,
      reportAccountError
    ]
  );

  const loadLinuxDoEditorData = useCallback(
    async <T>(
      operation: 'load-templates' | 'load-poll-capabilities',
      read: (options: Parameters<typeof fetchLinuxDoTemplates>[0]) => Promise<T>,
      itemCount: (result: T) => number
    ) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('reply', operation, {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (!actionTopic || actionTopic.source !== 'linuxdo') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        throw new Error(`当前入口不支持 LinuxDo ${operation === 'load-templates' ? '模板' : '投票配置'}`);
      }
      const ownsRoute = captureConfirmation();
      let ticket: WritableSessionTicket | undefined;
      try {
        ticket = await ensureWritableSession('linuxdo');
        const requestTicket = ticket;
        assertWritableTicket(ticket);
        const result = await read({
          fetcher: withFetchGuard(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
            assertWritableTicket(requestTicket)
          ),
          userAgent: linuxDoUserAgent()
        });
        assertWritableTicket(ticket);
        finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: itemCount(result) });
        return result;
      } catch (error) {
        reportAccountError(error, ticket, trace, ownsRoute);
        if (isLoginRequiredError(error) && ownsRoute()) showLinuxDoVerification(errorMessage(error));
        finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: normalizeDiagnosticReason(error) });
        throw error;
      }
    },
    [
      assertWritableTicket,
      authenticatedFetcher,
      captureConfirmation,
      linuxDoUserAgent,
      reportAccountError,
      showLinuxDoVerification,
      ensureWritableSession,
      selectedTopic,
      topicDetail
    ]
  );
  const loadLinuxDoTemplates = useCallback(
    () => loadLinuxDoEditorData('load-templates', fetchLinuxDoTemplates, (items) => items.length),
    [loadLinuxDoEditorData]
  );
  const loadLinuxDoPollCapabilities = () => queryClient.fetchQuery(pollRulesQuery);

  const useLinuxDoTemplate = useCallback(
    async (id: string) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('reply', 'use-template', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (!actionTopic || actionTopic.source !== 'linuxdo') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        throw new Error('当前入口不支持 LinuxDo 模板');
      }
      const ownsRoute = captureConfirmation();
      let ticket: WritableSessionTicket | undefined;
      try {
        ticket = await ensureWritableSession('linuxdo');
        const requestTicket = ticket;
        assertWritableTicket(ticket);
        await recordLinuxDoTemplateUse({
          fetcher: withRequestBeforeSend(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
            assertWritableTicket(requestTicket)
          ),
          id,
          userAgent: linuxDoUserAgent()
        });
        assertWritableTicket(ticket, true);
        finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', serverConfirmed: true });
      } catch (error) {
        reportAccountError(error, ticket, trace, ownsRoute);
        const message = errorMessage(error);
        if (isLoginRequiredError(error) && ownsRoute()) {
          showLinuxDoVerification(message);
        }
        finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: normalizeDiagnosticReason(error) });
        throw error;
      }
    },
    [
      assertWritableTicket,
      authenticatedFetcher,
      captureConfirmation,
      linuxDoUserAgent,
      reportAccountError,
      showLinuxDoVerification,
      ensureWritableSession,
      selectedTopic,
      topicDetail
    ]
  );

  const setPolicyAcceptance = useCallback(
    async (policy: DiscoursePostPolicy, accepted: boolean) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (!activeRef.current || actionTopic?.source !== 'linuxdo' || policies.hasRequest()) return;
      const scope = policyScope;
      if (scope !== policyScopeRef.current) return;
      if (readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
        notify('操作已提交，请刷新公告核对阅读状态');
        return;
      }
      const decision = decisionForRef.current({
        action: 'policy',
        objectAllowed: accepted ? policy.canAccept : policy.canRevoke,
        targetPresent: /^[1-9]\d*$/.test(policy.postId)
      });
      if (!decision.allowed) {
        notify(topicActionDecisionMessage(decision));
        return;
      }
      const run = policies.claim({ scope, busyDuringConfirmation: true });
      if (!run) return;
      const controller = run.controller;
      const isCurrent = () =>
        policies.owns(run) && !controller.signal.aborted && activeRef.current && policyScopeRef.current === scope;
      const assertCurrent = (ticket: WritableSessionTicket, beforeSend = false) => {
        if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        assertWritableTicket(ticket);
        if (!beforeSend) return;
        if (readDiscoursePolicyWriteBlock(queryClient, ticket, policy)) {
          throw new HandledMutationError('操作已提交，请刷新公告核对阅读状态', 'blocked', 'permission_denied');
        }
        const current = [
          policyContentRef.current.topicDetail?.policy,
          ...policyContentRef.current.topicReplies.map((reply) => reply.policy)
        ].find((candidate) => candidate?.postId === policy.postId);
        if (current?.version !== policy.version || !(accepted ? current.canAccept : current.canRevoke)) {
          throw new HandledMutationError('公告状态已变化，请刷新后重试', 'blocked', 'permission_denied');
        }
      };
      try {
        if (!accepted) {
          const confirmed = await new Promise<boolean>((resolve) => {
            let settled = false;
            const finish = (value: boolean) => {
              if (settled) return;
              settled = true;
              controller.signal.removeEventListener('abort', cancel);
              resolve(value);
            };
            const cancel = () => finish(false);
            controller.signal.addEventListener('abort', cancel, { once: true });
            Alert.alert(
              '撤销阅读确认？',
              '撤销后将恢复为尚未确认阅读。',
              [
                { text: '取消', style: 'cancel', onPress: cancel },
                { text: '撤销确认', style: 'destructive', onPress: () => finish(true) }
              ],
              { cancelable: true, onDismiss: cancel }
            );
          });
          if (!confirmed || !isCurrent()) return;
        }
        if (!policies.beginSend(run)) return;
        const trace = beginDiagnosticTrace('topic', 'apply', { source: 'linuxdo' });
        await executeMutation(actionTopic as TopicDetail, {
          actionKey: `policy:${policy.postId}:${policy.version}`,
          busy: true,
          decision: { action: 'policy', objectAllowed: accepted ? policy.canAccept : policy.canRevoke },
          trace,
          isCurrent,
          task: async (ticket) => {
            assertCurrent(ticket, true);
            try {
              const result = await setLinuxDoPolicyAcceptance({
                policy,
                accepted,
                signal: controller.signal,
                userAgent: linuxDoUserAgent(),
                fetcher: withRequestBeforeSend(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
                  assertCurrent(ticket, true)
                )
              });
              assertCurrent(ticket);
              if (!result.confirmed) {
                const message = result.message || '操作结果尚未确认，请刷新公告核对';
                notify(message);
                throw new HandledMutationError(message, 'failure', 'invalid_response');
              }
              recordDiscoursePolicyReceipt(queryClient, ticket, {
                postId: policy.postId,
                version: policy.version,
                accepted
              });
              return {
                afterSuccess: async () => {
                  if (!isCurrent()) return false;
                  try {
                    const result = await refreshWholeTopicRef.current();
                    return result === 'completed' || result === true;
                  } catch {
                    return false;
                  }
                },
                successMessage: (refreshed) =>
                  refreshed === false
                    ? '提交已由原站确认，但阅读状态刷新失败，请刷新公告核对'
                    : '提交已由原站确认，阅读状态以刷新后的公告为准'
              };
            } catch (error) {
              if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
              if (
                error instanceof HandledMutationError ||
                isRawUnauthorized(error) ||
                errorRequiresAccountRecheck(error) ||
                isLinuxDoCloudflareError(error)
              )
                throw error;
              const message = errorMessage(error);
              if (isLoginRequiredError(error)) showLinuxDoVerification(message);
              else notify(message);
              throw new HandledMutationError(message, 'failure', normalizeDiagnosticReason(error));
            }
          }
        });
      } finally {
        policies.finish(run);
      }
    },
    [
      activeRef,
      assertWritableTicket,
      authenticatedFetcher,
      decisionForRef,
      executeMutation,
      linuxDoUserAgent,
      notify,
      policyAccount,
      policyContentRef,
      policyScope,
      policyScopeRef,
      queryClient,
      refreshWholeTopicRef,
      selectedTopic,
      showLinuxDoVerification,
      topicDetail,
      policies
    ]
  );

  const { editReply, submitReply, deleteReply } = useTopicReplyActions({
    active,
    openOriginalPage,
    authenticatedFetcher,
    linuxDoUserAgent,
    requestAccountRecheck,
    showLinuxDoVerification,
    sessionEpochs,
    ensureWritableSession,
    isWritableSessionTicketCurrent: currentWritableTicket,
    notify,
    siteSessionViewModels,
    topicDetail,
    topicReplies,
    topicSession,
    executeMutation,
    captureConfirmation,
    decisionFor,
    getReplyComposerIntent,
    assertReplyNotEnded,
    cacheKeys,
    queryClient,
    refreshRepliesAfterWrite,
    materializeNodeSeekPolls,
    runNodeSeekRequest,
    runLinuxDoRequest,
    runYaohuoRequest
  });
  const { votePoll, lockNodeSeekPoll } = useTopicPollActions({
    topicDetail,
    selectedTopic,
    getNodeSeekUserAgent,
    notify,
    executeMutation,
    captureConfirmation,
    decisionFor,
    setUnknownAction,
    assertWritableTicket,
    authenticatedFetcher,
    applyPollResult,
    runNodeSeekRequest,
    runLinuxDoRequest,
    runYaohuoRequest
  });
  return {
    actionBusy: actionBusy || replyFilePickerPending,
    ...(replyFilePickerPending ? { replyFilePickerPending: true } : {}),
    boostComposer,
    openBoostComposer,
    closeBoostComposer,
    changeBoostContent,
    submitBoost,
    deleteBoost,
    reactToPost,
    recheckLinuxDoPost,
    verifyLinuxDoInteractionConfig,
    linuxDoInteractionConfigQuery: queryOptions(linuxDoInteractionConfigQuery),
    replyImageUploading,
    bookmarkOnDiscourseSite,
    collectOnNodeSeekSite,
    decisionFor,
    deleteReply,
    editReply,
    favoriteOnYaohuoSite,
    interact,
    loadNodeSeekStardustPaymentPage,
    loadNodeSeekStardustStatus,
    loadLinuxDoPollCapabilities,
    loadLinuxDoTemplates,
    resolveLinuxDoUpload,
    policySubmissions,
    setPolicyAcceptance,
    lockNodeSeekPoll,
    payNodeSeekStardust,
    stardustPayments,
    stardustPayer,
    stardustReadScope,
    submitReply,
    uploadReplyImage,
    uploadReplyImageMarkup,
    uploadReplyVideoMarkup,
    pickReplyFiles,
    replyUploadProgress,
    replyUploadUncertain,
    loadReplyEmoji,
    searchReplyMentions,
    cancelReplyUpload,
    useLinuxDoTemplate,
    votePoll
  };
}

export type TopicActionsController = ReturnType<typeof useTopicActionsController>;
