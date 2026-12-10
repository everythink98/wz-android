import type { TopicDetail } from '@/domain/forum/models';
import type { NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { nodeSeekUserIdForSession, siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import {
  type Fetcher,
  RequestCanceledError,
  type RequestDispatchState,
  withRequestBeforeSend
} from '@/platform/network/request';
import {
  fetchNodeSeekStardustPaymentPage,
  fetchNodeSeekStardustStatus,
  nodeSeekStardustReceiverName
} from '@/sources/stardustPayments';
import { type NodeSeekTopicAction, nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { isConfirmedNodeSeekAction } from '@/sources/topicInteractions';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useCallback, useState } from 'react';
import { currentTopicActionTopic, isNodeSeekActionTopic } from './actionHelpers';
import { createStardustPayments } from './stardustPayments';
import { confirmNodeSeekStardustPayment } from './topicActionConfirmation';
import { HandledMutationError, isRawUnauthorized } from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';
import type { TopicSiteRequests } from './useTopicSiteRequests';

export function useTopicStardust(
  {
    siteSessionViewModels,
    active,
    sessionEpochs,
    isRouteFocused,
    getNodeSeekUserAgent,
    topicDetail,
    topicSession,
    notify
  }: Pick<
    TopicActionsRuntime,
    | 'siteSessionViewModels'
    | 'active'
    | 'sessionEpochs'
    | 'isRouteFocused'
    | 'getNodeSeekUserAgent'
    | 'topicDetail'
    | 'topicSession'
    | 'notify'
  >,
  {
    authenticatedFetcher,
    captureConfirmation,
    executeMutation,
    runNodeSeekRequest
  }: Pick<TopicWriteControls, 'authenticatedFetcher' | 'captureConfirmation' | 'executeMutation'> &
    Pick<TopicSiteRequests, 'runNodeSeekRequest'>
) {
  const selectedTopic = topicSession.state.selectedTopic;
  const detail = currentTopicActionTopic(topicDetail, selectedTopic);
  const nodeSeekUserId = nodeSeekUserIdForSession(siteSessionViewModels.nodeseek);
  const [stardustPayments] = useState(createStardustPayments);
  const stardustPayer = siteSessionIdentityKey(siteSessionViewModels.nodeseek);
  const stardustReadScope =
    active && isNodeSeekActionTopic(detail) ? JSON.stringify([detail.id, stardustPayer, sessionEpochs.nodeseek]) : null;
  const stardustScopeRef = useCommittedRef(stardustReadScope);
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
      let sendRequest: NodeSeekTopicAction;
      try {
        sendRequest = nodeSeekTopicActions.sendStardust({ receive });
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
  return {
    stardustPayments,
    stardustPayer,
    stardustReadScope,
    loadNodeSeekStardustPaymentPage,
    loadNodeSeekStardustStatus,
    payNodeSeekStardust
  };
}
