import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import {
  fetchNodeSeekStardustPaymentPage,
  fetchNodeSeekStardustStatus,
  nodeSeekStardustReceiverName,
  type NodeSeekStardustRead
} from '@/sources/stardustPayments';
import { type NodeSeekTopicAction, nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { isConfirmedNodeSeekAction } from '@/sources/topicInteractions';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCallback, useMemo } from 'react';
import {
  createStardustPayments,
  type PaymentOutcome,
  stardustTransfer,
  UNKNOWN_STARDUST_PAYMENT
} from './stardustPayments';
import { confirmNodeSeekStardustPayment } from './topicActionConfirmation';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { HandledMutationError, TopicWriteFailure, writeDeliveryOutcome } from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls, TopicActionScope } from './topicActionRuntime';
import type { TopicSiteRequests } from './useTopicSiteRequests';

// A transfer belongs to the payer, receiver and reference, independently of which topic displayed it.
const { paymentCommand, ...stardustPayments } = createStardustPayments();

type StardustReadContext = Pick<TopicActionsRuntime, 'isRouteFocused' | 'getNodeSeekUserAgent'> &
  Pick<TopicWriteControls, 'reject401Fetcher'>;
type StardustContext = StardustReadContext &
  Pick<TopicActionsRuntime, 'active' | 'sessionEpochs' | 'notify'> &
  Pick<TopicWriteControls, 'ownsActionVisit' | 'executeMutation'> &
  Pick<TopicActionScope, 'actionTopic' | 'actionDialogSignal'> &
  Pick<TopicSiteRequests, 'runNodeSeekRequest'>;

export function useStardustReads(
  { reject401Fetcher, getNodeSeekUserAgent, isRouteFocused }: StardustReadContext,
  stardustPayer: string | undefined,
  stardustReadScope: string | null
) {
  const visit = useScopedVisit(stardustReadScope);
  const runStardustRead = useCallback(
    async <Result>(
      receive: NodeSeekStardustReceive,
      read: (options: NodeSeekStardustRead) => Promise<Result>,
      partial: (result: Result) => boolean,
      signal?: AbortSignal
    ) => {
      const trace = beginDiagnosticTrace('topic', 'stardust-status', { source: 'nodeseek' });
      const assertCurrent = () => {
        if (!visit.isCurrent() || signal?.aborted || !isRouteFocused()) throw new RequestCanceledError();
      };
      try {
        assertCurrent();
        const result = await read({
          fetcher: withRequestBeforeSend(withDiagnosticFetcher(trace, reject401Fetcher), assertCurrent),
          receive,
          signal,
          userAgent: getNodeSeekUserAgent(),
          onPayment: () => {
            assertCurrent();
            stardustPayments.observePayment(stardustTransfer(stardustPayer, stardustReadScope, receive).recordsKey);
          }
        });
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
    [reject401Fetcher, getNodeSeekUserAgent, isRouteFocused, stardustPayer, stardustReadScope, visit]
  );
  const loadNodeSeekStardustStatus = useCallback(
    (receive: NodeSeekStardustReceive, signal?: AbortSignal) =>
      runStardustRead(
        receive,
        (options) => fetchNodeSeekStardustStatus({ ...options, currentMemberId: stardustPayer }),
        (status) => Boolean(status.partial) || status.paid === null,
        signal
      ),
    [stardustPayer, runStardustRead]
  );
  const loadNodeSeekStardustPaymentPage = useCallback(
    (receive: NodeSeekStardustReceive, beforeId: number | undefined, signal: AbortSignal) =>
      runStardustRead(
        receive,
        (options) => fetchNodeSeekStardustPaymentPage({ ...options, beforeId }),
        (page) => page.continuation.kind !== 'end',
        signal
      ),
    [runStardustRead]
  );
  return { loadNodeSeekStardustPaymentPage, loadNodeSeekStardustStatus };
}

export function useTopicStardust(context: StardustContext, nodeSeekUserId: number | null) {
  const {
    active,
    sessionEpochs,
    notify,
    actionDialogSignal,
    ownsActionVisit,
    executeMutation,
    runNodeSeekRequest,
    actionTopic
  } = context;
  const stardustPayer = nodeSeekUserId ? String(nodeSeekUserId) : undefined;
  const stardustReadScope =
    active && actionTopic?.source === 'nodeseek' ? JSON.stringify([stardustPayer, sessionEpochs.nodeseek]) : null;
  const { reject401Fetcher, getNodeSeekUserAgent, isRouteFocused } = context;
  const reads = useStardustReads(
    { reject401Fetcher, getNodeSeekUserAgent, isRouteFocused },
    stardustPayer,
    stardustReadScope
  );
  const sendPayment = useCallback(
    async (receive: NodeSeekStardustReceive): Promise<PaymentOutcome> => {
      const trace = beginDiagnosticTrace('topic', 'stardust-payment', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (actionTopic?.source !== 'nodeseek') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        notify('当前主题不支持 Stardust');
        return 'failed';
      }
      let sendRequest: NodeSeekTopicAction<'send-stardust'>;
      try {
        sendRequest = nodeSeekTopicActions.sendStardust({ receive });
      } catch (error) {
        const message = errorMessage(error);
        finishDiagnosticTrace(trace, 'failure', { source: 'nodeseek', reason: 'invalid_request' });
        notify(message);
        return 'failed';
      }
      const { paymentKey } = stardustTransfer(stardustPayer, stardustReadScope, receive);
      const cancelPayment = () => {
        throw new HandledMutationError('已取消付款', 'canceled', 'canceled');
      };
      const beforeSend = () => {
        if (!ownsActionVisit()) cancelPayment();
        if (!stardustPayments.snapshot(paymentKey)?.closed) return;
        notify('该收款已关闭');
        cancelPayment();
      };
      const result = await executeMutation(actionTopic, {
        intent: 'write',
        actionKey: 'stardust-payment',
        busy: true,
        decision: { action: 'pay' },
        trace,
        task: async (ticket, { dispatchState }) => {
          const prepareResult = await runNodeSeekRequest(
            nodeSeekTopicActions.prepareStardust({ receiverId: receive.receiverMemberId }),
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
          if (!(await confirmNodeSeekStardustPayment(actionDialogSignal(), receive, receiverName))) cancelPayment();
          beforeSend();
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
            if (error instanceof HandledMutationError && error.outcome === 'canceled') throw error;
            const delivery = writeDeliveryOutcome({ dispatchState }, error);
            if (isRawUnauthorized(error)) throw new TopicWriteFailure(delivery, error);
            if (delivery === 'confirmed') throw new TopicWriteFailure(delivery, error);
            if (delivery === 'not-sent' || delivery === 'rejected') {
              if (!(error instanceof HandledMutationError) || error.outcome === 'failure') notify(errorMessage(error));
              throw new TopicWriteFailure(delivery, error);
            }
            notify(UNKNOWN_STARDUST_PAYMENT);
            throw new TopicWriteFailure(
              delivery,
              new HandledMutationError(UNKNOWN_STARDUST_PAYMENT, 'failure', 'invalid_response')
            );
          }
          return { receipt: 'confirmed', successMessage: '付款已由 NodeSeek 确认' };
        }
      });
      if (result.receipt === 'confirmed') return 'submitted';
      if (result.receipt === 'uncertain') return 'unknown';
      if (result.receipt === 'not-sent' && result.reason === 'canceled') return 'canceled';
      return 'failed';
    },
    [
      actionDialogSignal,
      ownsActionVisit,
      executeMutation,
      notify,
      runNodeSeekRequest,
      actionTopic,
      stardustPayer,
      stardustReadScope
    ]
  );
  const payNodeSeekStardust = useMemo(
    () => paymentCommand(stardustPayer, stardustReadScope, sendPayment),
    [stardustPayer, stardustReadScope, sendPayment]
  );
  return {
    stardustPayments,
    stardustPayer,
    stardustReadScope,
    ...reads,
    payNodeSeekStardust
  };
}
