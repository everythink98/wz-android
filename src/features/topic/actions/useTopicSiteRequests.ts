import type { Topic } from '@/domain/forum/models';
import type { PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { markDiagnosticStage, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import type { Fetcher, RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import { isConfirmedUploadRejection } from '@/platform/network/uploadOutcome';
import { materializePendingNodeSeekPolls, PendingNodeSeekPollError } from '@/sources/pendingNodeSeekPolls';
import { captureReadRoute, isReadRequest } from '@/sources/readSession';
import { extractYaohuoSid, readLinuxDoReplyEditTarget, readLinuxDoReplyTarget } from '@/sources/replyContent';
import { replyAccepted, type ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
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
  writeFetcher,
  type TopicWriteDelivery,
  mutationFailure,
  TopicWriteFailure,
  unconfirmedWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';
import { privateReplyTarget } from './replyTarget';

type SiteWriteArgs = [trace: DiagnosticTrace, ticket: WritableSessionTicket];
type BeforeSend = { beforeSend: () => void };
type InteractionDelivery = { dispatchState: RequestDispatchState };
type WithReceipt = { delivery: TopicWriteDelivery };
type NodeSeekCall =
  | [NodeSeekTopicAction<'reply' | 'edit-reply'>, ...SiteWriteArgs, BeforeSend & WithReceipt]
  | [NodeSeekTopicAction<'prepare-stardust'>, ...SiteWriteArgs, BeforeSend]
  | [NodeSeekTopicAction<'create-poll' | 'send-stardust'>, ...SiteWriteArgs, BeforeSend & InteractionDelivery]
  | [NodeSeekTopicAction<'interaction'>, ...SiteWriteArgs, Partial<BeforeSend> & InteractionDelivery];

type YaohuoCall =
  | [YaohuoTopicAction<'delete-reply'>, ...SiteWriteArgs, BeforeSend & WithReceipt]
  | [YaohuoTopicAction<'favorite' | 'vote'>, ...SiteWriteArgs, WithReceipt];

type ReplyWriteOptions = BeforeSend & WithReceipt & { replyTopic: Topic };
type UploadOptions = BeforeSend &
  InteractionDelivery & {
    uploadFetcher: Fetcher;
    replyTopic: Topic;
    editedReply?: ReplyEditTarget;
    signal: AbortSignal;
    onUploadProgress: (event: UploadProgressEvent) => void;
  };
type LinuxDoAction<K extends DiscourseAction['type']> = Extract<DiscourseAction, { type: K }>;
type LinuxDoCall =
  | [LinuxDoAction<'edit-post'>, ...SiteWriteArgs, ReplyWriteOptions & { editedReply: ReplyEditTarget }]
  | [LinuxDoAction<'delete-post'>, ...SiteWriteArgs, ReplyWriteOptions]
  | [LinuxDoAction<'upload'>, ...SiteWriteArgs, UploadOptions]
  | [LinuxDoAction<'get-post'>, ...SiteWriteArgs];

export function useTopicSiteRequests(
  {
    getNodeSeekUserAgent,
    getReadRouteSignal,
    linuxDoUserAgent,
    openLogin,
    notify
  }: Pick<
    TopicActionsRuntime,
    'getNodeSeekUserAgent' | 'getReadRouteSignal' | 'linuxDoUserAgent' | 'openLogin' | 'notify'
  >,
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
      const delivery = 'delivery' in options ? options.delivery : undefined;
      assertWritableTicket(ticket);
      markDiagnosticStage(trace, 'credential', {
        source: 'nodeseek',
        state: 'ready',
        hasCredential: true,
        credentialSource: 'managed-cookie-jar'
      });
      try {
        const result = await request.send({
          fetcher: writeFetcher(
            withDiagnosticFetcher(trace, reject401Fetcher),
            () => {
              assertWritableTicket(ticket);
              beforeSend?.();
            },
            delivery ?? dispatchState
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
      ...args: [...SiteWriteArgs, BeforeSend & WithReceipt]
    ): Promise<NonNullable<Result['replyReceipt']>>;
    function run(...args: YaohuoCall): Promise<Result>;
    async function run(
      request: YaohuoTopicAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      operation: WithReceipt & Partial<BeforeSend>
    ) {
      assertWritableTicket(ticket);
      const writingReply = request.kind === 'reply';
      try {
        if (operation.beforeSend) {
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
          operation.beforeSend?.();
        };
        const result = await request.send({
          trace,
          fetcher: withRequestBeforeSend(actionFetcher, assertBeforeSend),
          submit: writeFetcher(actionFetcher, assertBeforeSend, operation.delivery)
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
  const linuxDoTransport = useCallback(
    (trace?: DiagnosticTrace, privateMessage?: boolean, signal?: AbortSignal) => {
      const fetcher = trace ? withDiagnosticFetcher(trace, reject401Fetcher) : reject401Fetcher;
      const route = privateMessage ? captureReadRoute(getReadRouteSignal) : undefined;
      return { fetcher: route ? route.messageFetcher(fetcher, signal) : fetcher, route };
    },
    [getReadRouteSignal, reject401Fetcher]
  );
  const runLinuxDoRequest = useMemo(() => {
    function request(
      action: LinuxDoAction<'reply'>,
      ...args: [...SiteWriteArgs, ReplyWriteOptions]
    ): Promise<ReplyWriteReceipt>;
    function request<Action extends LinuxDoInteraction>(
      action: Action,
      ...args: [...SiteWriteArgs, WithReceipt & Partial<BeforeSend>]
    ): Promise<Extract<LinuxDoInteractionReceipt, { type: Action['type'] }>>;
    function request(...args: LinuxDoCall): ReturnType<typeof runDiscourseTopicAction>;
    async function request(
      action: DiscourseAction,
      trace: DiagnosticTrace,
      ticket: WritableSessionTicket,
      {
        delivery,
        beforeSend,
        dispatchState,
        replyTopic,
        editedReply,
        uploadFetcher,
        signal,
        onUploadProgress
      }: Partial<ReplyWriteOptions & UploadOptions> = {}
    ) {
      assertWritableTicket(ticket);
      beforeSend?.();
      const change = action.type === 'edit-post' || action.type === 'delete-post';
      const writingReply = change || action.type === 'reply';
      try {
        assertWritableTicket(ticket);
        const assertBeforeSend = () => {
          assertWritableTicket(ticket);
          beforeSend?.();
        };
        const expectPrivateMessage = privateReplyTarget(replyTopic, editedReply);
        // Uploads start with the rules read before the file is prepared.
        const actionFetcher = uploadFetcher ?? linuxDoTransport(trace, expectPrivateMessage, signal).fetcher;
        const read = withRequestBeforeSend(actionFetcher, assertBeforeSend);
        const write = writeFetcher(actionFetcher, assertBeforeSend, delivery ?? dispatchState);
        const transport = {
          fetcher: (input, init) => (isReadRequest(init) ? read : write)(input, init),
          signal,
          onUploadProgress,
          userAgent: linuxDoUserAgent()
        } satisfies Parameters<typeof runDiscourseTopicAction>[1];
        const finishTransport = (serverConfirmed: boolean) => {
          markDiagnosticStage(trace, 'transport', {
            source: 'linuxdo',
            state: serverConfirmed ? 'confirmed' : 'body-ready',
            ...(serverConfirmed ? { serverConfirmed: true } : {})
          });
          assertWritableTicket(ticket, serverConfirmed);
        };
        if (writingReply || action.type === 'upload') {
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
                expectPrivateMessage === true
                  ? { expectPrivateMessage: true }
                  : {
                      expectPrivateMessage,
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
              finishTransport(replyAccepted(receipt));
              return receipt;
            }
            const options = {
              signal,
              fetcher: read,
              linuxDoAccess: { authenticated: true, identityKey: ticket.identityKey, userAgent: transport.userAgent },
              expectPrivateMessage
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
        if (!writingReply && !uncertain) notify(failure.message);
        throw failure;
      }
    }
    return request;
  }, [assertWritableTicket, currentWritableTicket, linuxDoTransport, linuxDoUserAgent, notify, openLogin]);
  return { runNodeSeekRequest, materializeNodeSeekPolls, runYaohuoRequest, runLinuxDoRequest, linuxDoTransport };
}

export type TopicSiteRequests = ReturnType<typeof useTopicSiteRequests>;

export type SiteActionRequests = Pick<
  TopicSiteRequests,
  'runNodeSeekRequest' | 'runLinuxDoRequest' | 'runYaohuoRequest'
>;
