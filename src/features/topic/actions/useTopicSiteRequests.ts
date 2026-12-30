import type { Topic } from '@/domain/forum/models';
import type { PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import type { RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import { isConfirmedUploadRejection } from '@/platform/network/uploadOutcome';
import { materializePendingNodeSeekPolls, PendingNodeSeekPollError } from '@/sources/pendingNodeSeekPolls';
import { extractYaohuoSid, readLinuxDoReplyEditTarget, readLinuxDoReplyTarget } from '@/sources/replyContent';
import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { discourseReplyChangeReceipt } from '@/sources/replyReceipt';
import { forumSessionFailure } from '@/sources/sessionFailure';
import {
  type DiscourseAction,
  type LinuxDoInteraction,
  type LinuxDoInteractionReceipt,
  type NodeSeekTopicAction,
  runDiscourseTopicAction,
  runLinuxDoInteraction,
  submitLinuxDoReply,
  type YaohuoTopicAction
} from '@/sources/topicActionGateway';
import { isConfirmedNodeSeekAction } from '@/sources/topicInteractions';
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
  mutationFailure,
  TopicWriteFailure,
  unconfirmedWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';

type SiteWriteArgs = [trace: DiagnosticTrace, ticket: WritableSessionTicket];
type BeforeSend = { beforeSend: () => void };
type InteractionDelivery = { dispatchState: RequestDispatchState };
type NodeSeekCall =
  | [NodeSeekTopicAction<'reply' | 'edit-reply'>, ...SiteWriteArgs, BeforeSend & { replyDelivery: TopicWriteDelivery }]
  | [NodeSeekTopicAction<'prepare-stardust'>, ...SiteWriteArgs, BeforeSend]
  | [NodeSeekTopicAction<'create-poll' | 'send-stardust'>, ...SiteWriteArgs, BeforeSend & InteractionDelivery]
  | [NodeSeekTopicAction<'interaction'>, ...SiteWriteArgs, Partial<BeforeSend> & InteractionDelivery];

type YaohuoReplyDelivery = BeforeSend & { delivery: TopicWriteDelivery };
type YaohuoInteractionDelivery = { delivery: TopicWriteDelivery };

type LinuxDoRequestOptions = {
  delivery?: TopicWriteDelivery;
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
type LinuxDoReply = Extract<DiscourseAction, { type: 'reply' }>;

export function useTopicSiteRequests(
  {
    getNodeSeekUserAgent,
    linuxDoUserAgent,
    openLogin,
    notify
  }: Pick<TopicActionsRuntime, 'getNodeSeekUserAgent' | 'linuxDoUserAgent' | 'openLogin' | 'notify'>,
  {
    assertWritableTicket,
    currentWritableTicket,
    reject401Fetcher,
    assertReplyNotEnded
  }: Pick<
    TopicWriteControls,
    'assertWritableTicket' | 'currentWritableTicket' | 'reject401Fetcher' | 'assertReplyNotEnded'
  >
) {
  const runNodeSeekRequest = useCallback(
    async (...[request, trace, ticket, options]: NodeSeekCall) => {
      const beforeSend = 'beforeSend' in options ? options.beforeSend : undefined;
      const dispatchState = 'dispatchState' in options ? options.dispatchState : undefined;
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
            replyDelivery?.dispatchState ?? dispatchState
          ),
          userAgent: getNodeSeekUserAgent()
        });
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
        const failure = mutationFailure(error);
        if (request.kind !== 'create-poll' || !failure.serverRejected) assertWritableTicket(ticket);
        if (request.kind === 'create-poll' || request.kind === 'prepare-stardust') notify(failure.message);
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
          createPoll: (request, dispatchState) =>
            runNodeSeekRequest(request, trace, ticket, { beforeSend, dispatchState }),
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
        if (writingReply) assertReplyNotEnded();
        const actionFetcher = withDiagnosticFetcher(trace, reject401Fetcher);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          if (writingReply) assertReplyNotEnded();
          replyOperation?.beforeSend();
        };
        const result = await request.send({
          trace,
          fetcher: withRequestBeforeSend(actionFetcher, assertBeforeSend),
          submit: withRequestBeforeSend(
            observeWriteDelivery(actionFetcher, operation.delivery),
            assertBeforeSend,
            operation.delivery.dispatchState
          )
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
        throw mutationFailure(error);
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
    function request<Action extends LinuxDoInteraction>(
      action: Action,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      options: { delivery: TopicWriteDelivery } & Partial<BeforeSend>
    ): Promise<Extract<LinuxDoInteractionReceipt, { type: Action['type'] }>>;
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
        delivery: interactionDelivery,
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
      const delivery = replyDelivery ?? interactionDelivery;
      try {
        assertWritableTicket(ticket);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          beforeSend?.();
        };
        const change = action.type === 'edit-post' || action.type === 'delete-post';
        const actionFetcher = withDiagnosticFetcher(trace, reject401Fetcher);
        const read = withRequestBeforeSend(actionFetcher, assertBeforeSend);
        const write = withRequestBeforeSend(
          observeWriteDelivery(actionFetcher, delivery),
          assertBeforeSend,
          dispatchState ?? delivery?.dispatchState
        );
        const transport: Parameters<typeof runDiscourseTopicAction>[1] = {
          fetcher: (input, init) => (init?.method && init.method !== 'GET' ? write : read)(input, init),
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
                      categoryId: replyTopic.categoryId,
                      sessionEpoch: ticket.sessionEpoch,
                      isCurrent: () => currentWritableTicket(ticket),
                      onTooShort(minPostLength) {
                        const message = `此版块回复至少需要 ${minPostLength} 个字符`;
                        notify(message);
                        throw new HandledMutationError(message, 'blocked', 'not_ready');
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
        } else if (action.type !== 'get-post') {
          const receipt = await runLinuxDoInteraction(action, transport);
          if (receipt.type === 'rejected') {
            assertWritableTicket(ticket);
            notify(receipt.message);
            throw new HandledMutationError(receipt.message, 'failure', 'site_notice', false, true);
          }
          if (receipt.type === 'unconfirmed')
            throw new HandledMutationError('原站未确认这次操作', 'failure', 'invalid_response', false, false);
          finishTransport(true);
          return receipt;
        }
        const result = await runDiscourseTopicAction(action, transport);
        if (change && replyTopic) {
          assertReplyChangeReceipt(
            discourseReplyChangeReceipt(result, {
              topicId: replyTopic.id,
              postId: action.postId,
              action: action.type
            })
          );
        }
        finishTransport(change);
        return result;
      } catch (error) {
        const uncertain = delivery && writeDeliveryOutcome(delivery, error) === 'uncertain';
        if (uncertain && action.type === 'vote') throw new TopicWriteFailure('uncertain', error);
        if (uncertain && action.type === 'set-bookmark') {
          const message = '操作结果待核对。再次点击可读取原站状态。';
          notify(message);
          // Cancellation affects the UI, never the delivery evidence or the need for a readback.
          throw new TopicWriteFailure('uncertain', unconfirmedWriteFailure(error, message));
        }
        if (signal?.aborted || canceledRequest(error)) throw new RequestCanceledError();
        if (error instanceof HandledMutationError || isConfirmedUploadRejection(error)) throw error;
        if (forumSessionFailure(error)) throw error;
        const failure = mutationFailure(error);
        if (isLoginRequiredError(error)) {
          const message = failure.message;
          openLogin('linuxdo', message);
          throw new HandledMutationError(message, 'blocked', 'login_required');
        }
        // The upload may now belong to the same draft in a new foreground visit.
        if (action.type === 'upload') throw error;
        if (!replyDelivery && !uncertain) notify(failure.message);
        throw failure;
      }
    }
    return request;
  }, [assertWritableTicket, currentWritableTicket, reject401Fetcher, linuxDoUserAgent, notify, openLogin]);
  return { runNodeSeekRequest, materializeNodeSeekPolls, runYaohuoRequest, runLinuxDoRequest };
}

export type TopicSiteRequests = ReturnType<typeof useTopicSiteRequests>;

export type SiteActionRequests = Pick<
  TopicSiteRequests,
  'runNodeSeekRequest' | 'runLinuxDoRequest' | 'runYaohuoRequest'
>;
