import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import {
  type Fetcher,
  rejectUnauthorizedResponse,
  withFetchGuard,
  withRequestBeforeSend
} from '@/platform/network/request';
import {
  fetchLinuxDoTemplates,
  resolveLinuxDoUpload as fetchLinuxDoUploadUrl,
  loadYaohuoEmoji,
  loadYaohuoMentions,
  recordLinuxDoTemplateUse
} from '@/sources/composerGateway';
import { useCallback } from 'react';
import { isLoginRequiredError, isRawUnauthorized } from './topicActionDelivery';
import type { TopicActionContext } from './topicActionRuntime';

export function useTopicEditorTools({
  fetcher,
  ensureWritableSession,
  onSessionExpired,
  linuxDoUserAgent,
  showLinuxDoVerification,
  assertWritableTicket,
  authenticatedFetcher,
  captureConfirmation,
  currentWritableTicket,
  reportAccountError,
  currentViewRef,
  actionTopic
}: TopicActionContext) {
  const actionSource = actionTopic?.source;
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

  const runDiscourseEditorRequest = useCallback(
    async <Result>(
      operation: 'image-load' | 'load-templates' | 'use-template',
      request: (options: { fetcher: Fetcher; userAgent: string }) => Promise<Result>,
      count?: (result: Result) => number
    ) => {
      const image = operation === 'image-load';
      const write = operation === 'use-template';
      if (image && actionSource !== 'linuxdo') throw new Error('当前入口不支持图片地址解析');
      const trace = beginDiagnosticTrace('reply', operation, actionSource ? { source: actionSource } : {});
      if (actionSource !== 'linuxdo') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        throw new Error('当前入口不支持 LinuxDo 模板');
      }
      const ownsRoute = captureConfirmation();
      let ticket: WritableSessionTicket | undefined;
      try {
        const owner = await ensureWritableSession('linuxdo');
        ticket = owner;
        const assertOwner = () => assertWritableTicket(owner);
        assertOwner();
        const transport = withDiagnosticFetcher(trace, authenticatedFetcher);
        const result = await request({
          fetcher: write ? withRequestBeforeSend(transport, assertOwner) : withFetchGuard(transport, assertOwner),
          userAgent: linuxDoUserAgent()
        });
        assertWritableTicket(owner, write);
        finishDiagnosticTrace(
          trace,
          'success',
          image
            ? {}
            : {
                source: 'linuxdo',
                ...(write ? { serverConfirmed: true } : {}),
                ...(count ? { itemCount: count(result) } : {})
              }
        );
        return result;
      } catch (error) {
        reportAccountError(error, ticket, trace, ownsRoute);
        if (!image && isLoginRequiredError(error) && ownsRoute()) showLinuxDoVerification(errorMessage(error));
        finishDiagnosticTrace(trace, 'failure', {
          ...(image ? {} : { source: 'linuxdo' }),
          reason: normalizeDiagnosticReason(error)
        });
        throw error;
      }
    },
    [
      actionSource,
      assertWritableTicket,
      authenticatedFetcher,
      captureConfirmation,
      ensureWritableSession,
      linuxDoUserAgent,
      reportAccountError,
      showLinuxDoVerification
    ]
  );

  const resolveLinuxDoUpload = useCallback(
    (shortUrl: string) =>
      runDiscourseEditorRequest('image-load', (options) => fetchLinuxDoUploadUrl({ ...options, shortUrl })),
    [runDiscourseEditorRequest]
  );
  const loadLinuxDoTemplates = useCallback(
    () => runDiscourseEditorRequest('load-templates', fetchLinuxDoTemplates, (items) => items.length),
    [runDiscourseEditorRequest]
  );
  const useLinuxDoTemplate = useCallback(
    (id: string) =>
      runDiscourseEditorRequest('use-template', (options) => recordLinuxDoTemplateUse({ ...options, id })),
    [runDiscourseEditorRequest]
  );
  return { loadReplyEmoji, searchReplyMentions, resolveLinuxDoUpload, loadLinuxDoTemplates, useLinuxDoTemplate };
}
