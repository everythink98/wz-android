import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { nodeSeekUserIdForSession } from '@/domain/session/siteSessionState';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError, type RequestDispatchState, withRequestBeforeSend } from '@/platform/network/request';
import {
  fetchNodeSeekStardustPaymentPage,
  fetchNodeSeekStardustStatus,
  nodeSeekStardustReceiverName,
  type NodeSeekStardustRead
} from '@/sources/stardustPayments';
import { type NodeSeekTopicAction, nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { isConfirmedNodeSeekAction } from '@/sources/topicInteractions';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useCallback } from 'react';
import {
  createStardustPayments,
  type PaymentOutcome,
  stardustPaymentKey,
  stardustRecordsKey,
  UNKNOWN_STARDUST_PAYMENT
} from './stardustPayments';
import { confirmNodeSeekStardustPayment } from './topicActionConfirmation';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { HandledMutationError, writeDeliveryOutcome } from './topicActionDelivery';
import type { TopicWriteContext } from './useTopicSiteRequests';

// A transfer belongs to the payer, receiver and reference, independently of which topic displayed it.
const stardustPayments = createStardustPayments();

export function useTopicStardust({
  siteSessionViewModels,
  active,
  sessionEpochs,
  isRouteFocused,
  getNodeSeekUserAgent,
  notify,
  authenticatedFetcher,
  actionDialogSignal,
  ownsActionVisit,
  executeMutation,
  runNodeSeekRequest,
  actionTopic
}: TopicWriteContext) {
  const nodeSeekUserId = nodeSeekUserIdForSession(siteSessionViewModels.nodeseek);
  const stardustPayer = nodeSeekUserId ? String(nodeSeekUserId) : undefined;
  const stardustReadScope =
    active && actionTopic?.source === 'nodeseek' ? JSON.stringify([stardustPayer, sessionEpochs.nodeseek]) : null;
  const stardustScopeRef = useCommittedRef(stardustReadScope);
  const runStardustRead = useCallback(
    async <Result>(
      receive: NodeSeekStardustReceive,
      read: (options: NodeSeekStardustRead) => Promise<Result>,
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
        const result = await read({
          fetcher: withRequestBeforeSend(withDiagnosticFetcher(trace, authenticatedFetcher), assertCurrent),
          receive,
          signal,
          userAgent: getNodeSeekUserAgent(),
          onPayment: () => {
            assertCurrent();
            stardustPayments.observePayment(
              stardustRecordsKey(stardustReadScope, stardustPaymentKey(stardustPayer, receive))
            );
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
    [authenticatedFetcher, getNodeSeekUserAgent, isRouteFocused, stardustPayer, stardustReadScope, stardustScopeRef]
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
  const payNodeSeekStardust = useCallback(
    async (receive: NodeSeekStardustReceive): Promise<PaymentOutcome> => {
      const trace = beginDiagnosticTrace('topic', 'stardust-payment', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (actionTopic?.source !== 'nodeseek') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        notify('当前主题不支持 Stardust');
        return 'failed';
      }
      let sendRequest: NodeSeekTopicAction;
      try {
        sendRequest = nodeSeekTopicActions.sendStardust({ receive });
      } catch (error) {
        const message = errorMessage(error);
        finishDiagnosticTrace(trace, 'failure', { source: 'nodeseek', reason: 'invalid_request' });
        notify(message);
        return 'failed';
      }
      let outcome: PaymentOutcome = 'failed';
      const paymentKey = stardustPaymentKey(stardustPayer, receive);
      const cancelPayment = () => {
        outcome = 'canceled';
        throw new HandledMutationError('已取消付款', 'canceled', 'canceled');
      };
      const beforeSend = () => {
        if (!ownsActionVisit()) cancelPayment();
        if (!stardustPayments.snapshot(paymentKey)?.closed) return;
        notify('该收款已关闭');
        cancelPayment();
      };
      await executeMutation(actionTopic, {
        actionKey: 'stardust-payment',
        busy: true,
        decision: { action: 'pay' },
        trace,
        task: async (ticket) => {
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
            if (error instanceof HandledMutationError && error.outcome === 'canceled') throw error;
            const delivery = writeDeliveryOutcome({ dispatchState }, error);
            if (delivery === 'uncertain') outcome = 'unknown';
            if (isRawUnauthorized(error)) throw error;
            if (delivery === 'confirmed') {
              outcome = 'submitted';
              throw error;
            }
            if (delivery === 'failed') {
              if (!(error instanceof HandledMutationError) || error.outcome === 'failure') notify(errorMessage(error));
              throw error;
            }
            notify(UNKNOWN_STARDUST_PAYMENT);
            throw new HandledMutationError(UNKNOWN_STARDUST_PAYMENT, 'failure', 'invalid_response');
          }
          outcome = 'submitted';
          return { successMessage: '付款已由 NodeSeek 确认' };
        }
      });
      return outcome;
    },
    [actionDialogSignal, ownsActionVisit, executeMutation, notify, runNodeSeekRequest, actionTopic, stardustPayer]
  );
  return {
    stardustPayments,
    stardustPayer,
    stardustReadScope,
    loadNodeSeekStardustPaymentPage,
    loadNodeSeekStardustStatus,
    payNodeSeekStardust
  };
}
