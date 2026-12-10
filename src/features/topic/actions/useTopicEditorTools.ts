import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { rejectUnauthorizedResponse, withFetchGuard, withRequestBeforeSend } from '@/platform/network/request';
import {
  fetchLinuxDoTemplates,
  resolveLinuxDoUpload as fetchLinuxDoUploadUrl,
  loadYaohuoEmoji,
  loadYaohuoMentions,
  recordLinuxDoTemplateUse
} from '@/sources/composerGateway';
import type { RefObject } from 'react';
import { useCallback } from 'react';
import { currentTopicActionTopic } from './actionHelpers';
import { isLoginRequiredError, isRawUnauthorized } from './topicActionDelivery';
import type { TopicActionsRuntime, TopicActionView, TopicWriteControls } from './topicActionRuntime';

export function useTopicEditorTools(
  {
    topicSession,
    topicDetail,
    fetcher,
    ensureWritableSession,
    onSessionExpired,
    linuxDoUserAgent,
    showLinuxDoVerification
  }: Pick<
    TopicActionsRuntime,
    | 'topicSession'
    | 'topicDetail'
    | 'fetcher'
    | 'ensureWritableSession'
    | 'onSessionExpired'
    | 'linuxDoUserAgent'
    | 'showLinuxDoVerification'
  >,
  {
    assertWritableTicket,
    authenticatedFetcher,
    captureConfirmation,
    currentWritableTicket,
    reportAccountError,
    currentViewRef
  }: Pick<
    TopicWriteControls,
    | 'assertWritableTicket'
    | 'authenticatedFetcher'
    | 'captureConfirmation'
    | 'currentWritableTicket'
    | 'reportAccountError'
  > & { currentViewRef: RefObject<TopicActionView> }
) {
  const selectedTopic = topicSession.state.selectedTopic;
  const actionSource = currentTopicActionTopic(topicDetail, selectedTopic)?.source;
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
          currentViewRef.current.active &&
          currentWritableTicket(ticket)
        ) {
          onSessionExpired('yaohuo', ticket.sessionEpoch);
        }
        throw error;
      }
    },
    [
      actionSource,
      currentViewRef,
      assertWritableTicket,
      authenticatedFetcher,
      ensureWritableSession,
      fetcher,
      onSessionExpired,
      currentWritableTicket
    ]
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

  const loadLinuxDoTemplates = useCallback(async () => {
    const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
    const trace = beginDiagnosticTrace('reply', 'load-templates', {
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
      const result = await fetchLinuxDoTemplates({
        fetcher: withFetchGuard(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
          assertWritableTicket(requestTicket)
        ),
        userAgent: linuxDoUserAgent()
      });
      assertWritableTicket(ticket);
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: result.length });
      return result;
    } catch (error) {
      reportAccountError(error, ticket, trace, ownsRoute);
      if (isLoginRequiredError(error) && ownsRoute()) showLinuxDoVerification(errorMessage(error));
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: normalizeDiagnosticReason(error) });
      throw error;
    }
  }, [
    assertWritableTicket,
    authenticatedFetcher,
    captureConfirmation,
    linuxDoUserAgent,
    reportAccountError,
    showLinuxDoVerification,
    ensureWritableSession,
    selectedTopic,
    topicDetail
  ]);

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
  return { loadReplyEmoji, searchReplyMentions, resolveLinuxDoUpload, loadLinuxDoTemplates, useLinuxDoTemplate };
}
