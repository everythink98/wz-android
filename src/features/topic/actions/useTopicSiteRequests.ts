import { authenticatedReadScope } from '@/domain/forum/readPlan';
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
import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { discourseReplyChangeReceipt } from '@/sources/replyReceipt';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import {
  type DiscourseAction,
  type NodeSeekTopicAction,
  nodeSeekTopicActions,
  runDiscourseTopicAction,
  submitLinuxDoReply,
  type YaohuoTopicAction
} from '@/sources/topicActionGateway';
import {
  discourseActionResponseMessage,
  discourseWriteEvidence,
  isConfirmedNodeSeekAction
} from '@/sources/topicInteractions';
import { useCallback, useMemo } from 'react';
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
  TopicWriteFailure,
  unconfirmedWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';

type SiteWriteArgs = [trace: DiagnosticTrace, ticket: WritableSessionTicket];
type BeforeSend = { beforeSend: () => void };
type InteractionDelivery = { dispatchState: RequestDispatchState; notifyFailure: boolean };
type NodeSeekCall =
  | [NodeSeekTopicAction<'reply' | 'edit-reply'>, ...SiteWriteArgs, BeforeSend & { replyDelivery: TopicWriteDelivery }]
  | [NodeSeekTopicAction<'create-poll'>, ...SiteWriteArgs, BeforeSend & { pollCreation: PendingNodeSeekPollCreation }]
  | [NodeSeekTopicAction<'prepare-stardust'>, ...SiteWriteArgs, BeforeSend]
  | [NodeSeekTopicAction<'send-stardust'>, ...SiteWriteArgs, BeforeSend & InteractionDelivery]
  | [NodeSeekTopicAction<'interaction'>, ...SiteWriteArgs, Partial<BeforeSend> & InteractionDelivery];

type YaohuoReplyDelivery = BeforeSend & { delivery: TopicWriteDelivery };
type YaohuoInteractionDelivery = { delivery: TopicWriteDelivery };

type LinuxDoRequestOptions = {
  interactionReceipt?: {
    delivery: TopicWriteDelivery;
    accepts: (body: unknown, status?: number) => boolean;
  };
  beforeSend?: () => void;
  dispatchState?: RequestDispatchState;
  replyDelivery?: TopicWriteDelivery;
  replyTopic?: Topic;
  editedReply?: ReplyEditTarget;
  signal?: AbortSignal;
  onUploadProgress?: (event: UploadProgressEvent) => void;
};

type ReplyWriteOptions = Required<Pick<LinuxDoRequestOptions, 'replyTopic' | 'replyDelivery' | 'beforeSend'>>;
type UploadOptions = Required<
  Pick<LinuxDoRequestOptions, 'replyTopic' | 'beforeSend' | 'dispatchState' | 'signal' | 'onUploadProgress'>
> &
  Pick<LinuxDoRequestOptions, 'editedReply'>;
type InteractionOptions = Required<Pick<LinuxDoRequestOptions, 'interactionReceipt'>> &
  Pick<LinuxDoRequestOptions, 'beforeSend'>;
type LinuxDoReply = Extract<DiscourseAction, { type: 'reply' }>;
type LinuxDoInteraction = Extract<
  DiscourseAction,
  {
    type: 'set-like' | 'toggle-reaction' | 'create-boost' | 'delete-boost' | 'set-bookmark' | 'vote';
  }
>;

export function useTopicSiteRequests(
  {
    getNodeSeekUserAgent,
    linuxDoUserAgent,
    openLogin,
    notify
  }: Pick<TopicActionsRuntime, 'getNodeSeekUserAgent' | 'linuxDoUserAgent' | 'openLogin' | 'notify'>,
  {
    assertWritableTicket,
    reject401Fetcher,
    assertReplyNotEnded
  }: Pick<TopicWriteControls, 'assertWritableTicket' | 'reject401Fetcher' | 'assertReplyNotEnded'>
) {
  const runNodeSeekRequest = useCallback(
    async (...[request, trace, ticket, options]: NodeSeekCall) => {
      const beforeSend = 'beforeSend' in options ? options.beforeSend : undefined;
      const dispatchState = 'dispatchState' in options ? options.dispatchState : undefined;
      const notifyFailure = !('notifyFailure' in options) || options.notifyFailure;
      const pollCreation = 'pollCreation' in options ? options.pollCreation : undefined;
      const replyDelivery = 'replyDelivery' in options ? options.replyDelivery : undefined;
      assertWritableTicket(ticket);
      markDiagnosticStage(trace, 'credential', {
        source: 'nodeseek',
        state: 'ready',
        hasCredential: true,
        credentialSource: 'managed-cookie-jar'
      });
      try {
        const result = await request.send({
          fetcher: withRequestBeforeSend(
            observeWriteDelivery(withDiagnosticFetcher(trace, reject401Fetcher), replyDelivery),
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
        const serverConfirmed =
          request.kind !== 'prepare-stardust' && (request.kind === 'create-poll' || isConfirmedNodeSeekAction(result));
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
    [assertWritableTicket, reject401Fetcher, getNodeSeekUserAgent, notify]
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
  const runYaohuoRequest = useMemo(() => {
    type Result = Extract<Awaited<ReturnType<YaohuoTopicAction['send']>>, { status: 'confirmed' }>;
    function run(
      request: YaohuoTopicAction<'reply'>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: YaohuoReplyDelivery
    ): Promise<NonNullable<Result['replyReceipt']>>;
    function run(
      request: YaohuoTopicAction<'delete-reply'>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: YaohuoReplyDelivery
    ): Promise<Result>;
    function run(
      request: YaohuoTopicAction<'favorite' | 'vote'>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: YaohuoInteractionDelivery
    ): Promise<Result>;
    async function run(
      request: YaohuoTopicAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: YaohuoReplyDelivery | YaohuoInteractionDelivery
    ) {
      assertWritableTicket(ticket);
      const writingReply = request.kind === 'reply';
      const replyOperation = 'beforeSend' in operation ? operation : undefined;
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
        const actionFetcher = withDiagnosticFetcher(trace, reject401Fetcher);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          if (writingReply) assertReplyNotEnded();
          replyOperation?.beforeSend();
        };
        const result = await request.send({
          trace,
          fetcher: (input, init) => {
            const delivery = request.observesWrite(input, init?.method) ? operation.delivery : undefined;
            return withRequestBeforeSend(
              observeWriteDelivery(actionFetcher, delivery, init?.method === 'GET' ? 'GET' : 'POST'),
              assertBeforeSend,
              delivery?.dispatchState
            )(input, init);
          }
        });
        if (result.status === 'unknown') {
          assertWritableTicket(ticket);
          throw new HandledMutationError(result.message, 'failure', 'invalid_response');
        }
        if (writingReply && !result.replyReceipt)
          throw new HandledMutationError('妖火未确认回复，请先核对原帖', 'failure', 'invalid_response');
        markDiagnosticStage(trace, 'transport', { source: 'yaohuo', state: 'confirmed', serverConfirmed: true });
        assertWritableTicket(ticket, true);
        return writingReply ? result.replyReceipt : result;
      } catch (error) {
        if (error instanceof HandledMutationError || canceledRequest(error)) throw error;
        if (isRawUnauthorized(error)) throw error;
        assertWritableTicket(ticket);
        throw siteActionFailure(error);
      }
    }
    return run;
  }, [assertReplyNotEnded, assertWritableTicket, reject401Fetcher]);
  const runLinuxDoRequest = useMemo(() => {
    function request(
      action: LinuxDoReply,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: ReplyWriteOptions
    ): Promise<ReplyWriteReceipt>;
    function request(
      action: LinuxDoInteraction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: InteractionOptions
    ): ReturnType<typeof runDiscourseTopicAction>;
    function request(
      action: Extract<DiscourseAction, { type: 'edit-post' }>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: ReplyWriteOptions & { editedReply: ReplyEditTarget }
    ): ReturnType<typeof runDiscourseTopicAction>;
    function request(
      action: Extract<DiscourseAction, { type: 'delete-post' }>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: ReplyWriteOptions
    ): ReturnType<typeof runDiscourseTopicAction>;
    function request(
      action: Extract<DiscourseAction, { type: 'upload' }>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: UploadOptions
    ): ReturnType<typeof runDiscourseTopicAction>;
    function request(
      action: Extract<DiscourseAction, { type: 'get-post' }>,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket
    ): ReturnType<typeof runDiscourseTopicAction>;
    async function request(
      action: DiscourseAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      {
        interactionReceipt,
        beforeSend,
        dispatchState,
        replyDelivery,
        replyTopic,
        editedReply,
        signal,
        onUploadProgress
      }: LinuxDoRequestOptions = {}
    ) {
      assertWritableTicket(ticket);
      beforeSend?.();
      const delivery = replyDelivery ?? interactionReceipt?.delivery;
      try {
        assertWritableTicket(ticket);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          beforeSend?.();
        };
        const change = action.type === 'edit-post' || action.type === 'delete-post';
        const transport: Parameters<typeof runDiscourseTopicAction>[1] = {
          interactionAccepted: interactionReceipt?.accepts,
          fetcher: (input, init) =>
            withRequestBeforeSend(
              observeWriteDelivery(withDiagnosticFetcher(trace, reject401Fetcher), delivery),
              assertBeforeSend,
              init?.method && init.method !== 'GET' ? (dispatchState ?? delivery?.dispatchState) : undefined
            )(input, init),
          signal,
          onUploadProgress,
          userAgent: linuxDoUserAgent()
        };
        const finishTransport = (serverConfirmed: boolean) => {
          markDiagnosticStage(trace, 'transport', {
            source: 'linuxdo',
            state: serverConfirmed ? 'confirmed' : 'body-ready',
            ...(serverConfirmed ? { serverConfirmed: true } : {})
          });
          assertWritableTicket(ticket, serverConfirmed);
        };
        if (change || action.type === 'reply' || action.type === 'upload') {
          if (
            !replyTopic ||
            replyTopic.source !== 'linuxdo' ||
            (action.type === 'reply' && String(action.topicId) !== replyTopic.id) ||
            (action.type === 'edit-post' && action.postId !== editedReply?.commentId)
          ) {
            throw new HandledMutationError('回复目标已变化，请重新打开主题', 'stale', 'stale');
          }
          if (action.type !== 'delete-post') {
            const scope = replyTopic.privateMessageScope;
            if (scope && (scope.identityKey !== ticket.identityKey || scope.sessionEpoch !== ticket.sessionEpoch))
              throw new HandledMutationError('私信所属登录会话已变化', 'stale', 'stale');
            if (action.type === 'reply') {
              const receipt = await submitLinuxDoReply(
                action,
                { ...transport, identityKey: ticket.identityKey },
                replyTopic.isPrivateMessage === true
                  ? { expectPrivateMessage: true }
                  : {
                      expectPrivateMessage: replyTopic.isPrivateMessage,
                      validatePublicReply(targetTopic) {
                        const targetCategoryId =
                          targetTopic.category_id === undefined || targetTopic.category_id === null
                            ? replyTopic.categoryId
                            : String(targetTopic.category_id);
                        const minPostLength = cachedLinuxDoCategoryMinPostLength(
                          targetCategoryId,
                          authenticatedReadScope(ticket.sessionEpoch)
                        );
                        if (minPostLength && action.content.trim().length < minPostLength) {
                          const message = `此版块回复至少需要 ${minPostLength} 个字符`;
                          notify(message);
                          throw new HandledMutationError(message, 'blocked', 'not_ready');
                        }
                      }
                    }
              );
              finishTransport(receipt.kind === 'confirmed' || receipt.kind === 'enqueued');
              return receipt;
            }
            const options = {
              signal,
              fetcher: withRequestBeforeSend(reject401Fetcher, assertBeforeSend),
              linuxDoAccess: { authenticated: true, identityKey: ticket.identityKey, userAgent: linuxDoUserAgent() },
              expectPrivateMessage: editedReply?.isPrivateMessage ?? replyTopic.isPrivateMessage
            };
            if (editedReply) await readLinuxDoReplyEditTarget(replyTopic.id, editedReply, options);
            else await readLinuxDoReplyTarget(replyTopic.id, options);
            assertBeforeSend();
          }
        }
        const result = await runDiscourseTopicAction(action, transport);
        if (interactionReceipt) {
          const accepted = interactionReceipt.accepts(result, delivery?.status);
          const evidence = discourseWriteEvidence(result, accepted ? 'applied' : undefined);
          if (isRecord(result) && evidence === 'rejected') {
            assertWritableTicket(ticket);
            const message = discourseActionResponseMessage(result, '原站拒绝了这次操作');
            notify(message);
            throw new HandledMutationError(message, 'failure', 'site_notice', false, true);
          }
          if (!accepted || evidence !== 'success')
            throw new HandledMutationError('原站未确认这次操作', 'failure', 'invalid_response', false, false);
        }
        if (change && replyTopic) {
          assertReplyChangeReceipt(
            discourseReplyChangeReceipt(result, {
              topicId: replyTopic.id,
              postId: action.postId,
              action: action.type
            })
          );
        }
        finishTransport(Boolean(interactionReceipt || (change && replyTopic)));
        return result;
      } catch (error) {
        const uncertain = delivery && writeDeliveryOutcome(delivery, error) === 'uncertain';
        if (uncertain && (action.type === 'vote' || action.type === 'set-bookmark')) {
          const message = '操作结果待核对。再次点击可读取原站状态。';
          notify(message);
          // Cancellation affects the UI, never the delivery evidence or the need for a readback.
          throw new TopicWriteFailure('uncertain', unconfirmedWriteFailure(error, message));
        }
        if (signal?.aborted || canceledRequest(error)) throw new RequestCanceledError();
        if (error instanceof HandledMutationError || isConfirmedUploadRejection(error)) throw error;
        if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error) || isLinuxDoCloudflareError(error))
          throw error;
        const failure = siteActionFailure(error);
        if (isLoginRequiredError(error)) {
          const message = failure.message;
          openLogin('linuxdo', message);
          throw new HandledMutationError(message, 'blocked', 'login_required');
        }
        if (!replyDelivery && !uncertain) notify(failure.message);
        throw failure;
      }
    }
    return request;
  }, [assertWritableTicket, reject401Fetcher, linuxDoUserAgent, notify, openLogin]);
  return { runNodeSeekRequest, materializeNodeSeekPolls, runYaohuoRequest, runLinuxDoRequest };
}

export type TopicSiteRequests = ReturnType<typeof useTopicSiteRequests>;

export type SiteActionRequests = Pick<
  TopicSiteRequests,
  'runNodeSeekRequest' | 'runLinuxDoRequest' | 'runYaohuoRequest'
>;
