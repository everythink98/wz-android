import { isRecord } from '@/domain/forum/html';
import type { Topic } from '@/domain/forum/models';
import type { PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import type { RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import { isConfirmedUploadRejection } from '@/platform/network/uploadOutcome';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import type { PendingNodeSeekPollCreation } from '@/sources/pendingNodeSeekPolls';
import { materializePendingNodeSeekPolls, PendingNodeSeekPollError } from '@/sources/pendingNodeSeekPolls';
import {
  cachedLinuxDoCategoryMinPostLength,
  extractYaohuoSid,
  readLinuxDoReplyEditTarget,
  readLinuxDoReplyTarget
} from '@/sources/replyContent';
import { discourseReplyChangeReceipt, discourseReplyReceipt } from '@/sources/replyReceipt';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import {
  type DiscourseAction,
  type NodeSeekTopicAction,
  nodeSeekTopicActions,
  runDiscourseTopicAction,
  type YaohuoTopicAction
} from '@/sources/topicActionGateway';
import {
  discourseActionResponseMessage,
  discourseWriteEvidence,
  isConfirmedNodeSeekAction
} from '@/sources/topicInteractions';
import { useCallback } from 'react';
import type { ReplyEditTarget } from '../model/types';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import {
  assertReplyChangeReceipt,
  canceledRequest,
  HandledMutationError,
  isLoginRequiredError,
  observeWriteDelivery,
  type TopicWriteDelivery,
  siteActionFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicActionContext, TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';

type YaohuoWriteOperation =
  | { kind: 'vote' }
  | { kind: 'favorite'; delivery: TopicWriteDelivery }
  | { kind: 'reply' | 'delete-reply'; delivery: TopicWriteDelivery; beforeSend: () => void };

type NodeSeekRequestOptions = {
  beforeSend?: () => void;
  dispatchState?: RequestDispatchState;
  notifyFailure?: boolean;
  pollCreation?: PendingNodeSeekPollCreation;
  replyDelivery?: TopicWriteDelivery;
};

type LinuxDoRequestOptions = {
  // Route actions keep a receipt key. In-post interactions track uncertainty on the post itself.
  interactionReceipt?: ({ key: string } | { delivery: TopicWriteDelivery }) & {
    accepts: (body: unknown, status?: number) => boolean;
  };
  beforeSend?: () => void;
  dispatchState?: RequestDispatchState;
  replyDelivery?: TopicWriteDelivery;
  replyChangeTopicId?: string;
  replyTopic?: Topic;
  editedReply?: ReplyEditTarget;
  signal?: AbortSignal;
  onUploadProgress?: (event: UploadProgressEvent) => void;
};

export function useTopicSiteRequests(
  {
    getNodeSeekUserAgent,
    linuxDoUserAgent,
    openLogin,
    notify
  }: Pick<TopicActionsRuntime, 'getNodeSeekUserAgent' | 'linuxDoUserAgent' | 'openLogin' | 'notify'>,
  {
    assertWritableTicket,
    authenticatedFetcher,
    assertReplyNotEnded,
    setUnknownAction
  }: Pick<
    TopicWriteControls,
    'assertWritableTicket' | 'authenticatedFetcher' | 'assertReplyNotEnded' | 'setUnknownAction'
  >
) {
  const runNodeSeekRequest = useCallback(
    async (
      request: NodeSeekTopicAction,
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
        const result = await request({
          fetcher: withRequestBeforeSend(
            observeWriteDelivery(withDiagnosticFetcher(trace, authenticatedFetcher), replyDelivery),
            () => {
              assertWritableTicket(ticket);
              beforeSend?.();
            },
            pollCreation?.dispatchState ?? replyDelivery?.dispatchState ?? dispatchState
          ),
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
        const failure = siteActionFailure(error);
        if (!pollCreation || !failure.serverRejected) assertWritableTicket(ticket);
        if (notifyFailure && !replyDelivery) notify(failure.message);
        throw failure;
      }
    },
    [assertWritableTicket, authenticatedFetcher, getNodeSeekUserAgent, notify]
  );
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
            runNodeSeekRequest(nodeSeekTopicActions.createPoll({ poll }), trace, ticket, { beforeSend, pollCreation }),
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
      request: YaohuoTopicAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: YaohuoWriteOperation
    ) => {
      assertWritableTicket(ticket);
      const writingReply = operation.kind === 'reply';
      const replyOperation = operation.kind === 'reply' || operation.kind === 'delete-reply' ? operation : undefined;
      const replyDelivery = replyOperation?.delivery;
      const favoriteDelivery = operation.kind === 'favorite' ? operation.delivery : undefined;
      try {
        if (replyOperation) {
          const cookieRead = await readManagedCookieHeader(request.cookieUrl);
          assertWritableTicket(ticket);
          if (cookieRead.status !== 'ok')
            throw new HandledMutationError(
              cookieRead.status === 'error' ? cookieRead.message : '当前安装包不支持读取 WebView Cookie',
              'blocked',
              'identity_pending'
            );
          extractYaohuoSid(cookieRead.header);
        }
        assertWritableTicket(ticket);
        if (writingReply) assertReplyNotEnded();
        const actionFetcher = withDiagnosticFetcher(trace, authenticatedFetcher);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          if (writingReply) assertReplyNotEnded();
          replyOperation?.beforeSend();
        };
        const result = await request.send({
          trace,
          fetcher: (input, init) => {
            const delivery = request.observesWrite(input, init?.method)
              ? (favoriteDelivery ?? replyDelivery)
              : undefined;
            return withRequestBeforeSend(
              observeWriteDelivery(actionFetcher, delivery, init?.method === 'GET' ? 'GET' : 'POST'),
              assertBeforeSend,
              delivery?.dispatchState
            )(input, init);
          }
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
        const failure = siteActionFailure(error);
        if (!replyDelivery && !favoriteDelivery) notify(failure.message);
        throw failure;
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
      const delivery: TopicWriteDelivery | undefined =
        replyDelivery ??
        (interactionReceipt &&
          ('delivery' in interactionReceipt ? interactionReceipt.delivery : { dispatchState: { mayHaveSent: false } }));
      const markUnconfirmed = (key: string) => {
        assertWritableTicket(ticket);
        setUnknownAction(key, true);
      };
      const pendingVerification = () => {
        const message = '操作结果待核对。再次点击可读取原站状态。';
        notify(message);
        return new HandledMutationError(message, 'failure', 'unconfirmed');
      };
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
        const result = await runDiscourseTopicAction(action, {
          interactionAccepted: interactionReceipt?.accepts,
          fetcher: (input, init) =>
            withRequestBeforeSend(
              observeWriteDelivery(withDiagnosticFetcher(trace, authenticatedFetcher), delivery),
              assertBeforeSend,
              init?.method && init.method !== 'GET' ? (dispatchState ?? delivery?.dispatchState) : undefined
            )(input, init),
          signal,
          onUploadProgress,
          userAgent: linuxDoUserAgent()
        });
        const accepted = interactionReceipt?.accepts(result, delivery?.status);
        const evidence = discourseWriteEvidence(result, accepted ? 'applied' : undefined);
        if (interactionReceipt && isRecord(result) && evidence === 'rejected') {
          assertWritableTicket(ticket);
          const message = discourseActionResponseMessage(result, '原站拒绝了这次操作');
          notify(message);
          throw new HandledMutationError(message, 'failure', 'site_notice', false, true);
        }
        if (interactionReceipt && (!accepted || evidence !== 'success')) {
          if ('delivery' in interactionReceipt)
            throw new HandledMutationError('原站未确认这次操作', 'failure', 'invalid_response', false, false);
          markUnconfirmed(interactionReceipt.key);
          throw pendingVerification();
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
        const uncertain = delivery && writeDeliveryOutcome(delivery, error) === 'uncertain';
        const keyedInteraction = uncertain && interactionReceipt && 'key' in interactionReceipt;
        if (keyedInteraction) markUnconfirmed(interactionReceipt.key);
        // An expired account and an unconfirmed write are independent observations.
        if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error) || isLinuxDoCloudflareError(error))
          throw error;
        if (keyedInteraction) throw pendingVerification();
        const failure = siteActionFailure(error);
        if (isLoginRequiredError(error)) {
          const message = failure.message;
          openLogin('linuxdo', message);
          throw new HandledMutationError(message, 'blocked', 'login_required');
        }
        if (!replyDelivery && !uncertain) notify(failure.message);
        throw failure;
      }
    },
    [assertWritableTicket, authenticatedFetcher, linuxDoUserAgent, notify, setUnknownAction, openLogin]
  );
  return { runNodeSeekRequest, materializeNodeSeekPolls, runYaohuoRequest, runLinuxDoRequest };
}

type TopicSiteRequests = ReturnType<typeof useTopicSiteRequests>;

export type TopicWriteContext = TopicActionContext & TopicSiteRequests;
