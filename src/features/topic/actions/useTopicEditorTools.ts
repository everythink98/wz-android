import type { TopicSiteRequests } from './useTopicSiteRequests';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { type Fetcher, withFetchGuard, withRequestBeforeSend } from '@/platform/network/request';
import {
  fetchLinuxDoTemplates,
  resolveLinuxDoUpload as fetchLinuxDoUploadUrl,
  loadYaohuoEmoji,
  loadYaohuoMentions,
  recordLinuxDoTemplateUse
} from '@/sources/composerGateway';
import { useCallback } from 'react';
import { isLoginRequiredError } from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls, TopicActionScope } from './topicActionRuntime';
import { linuxDoComposerServices } from '@/ui/composer/linuxDoComposerServices';

export function useTopicEditorTools(
  {
    fetcher,
    ensureWritableSession,
    linuxDoUserAgent,
    openLogin,
    assertWritableTicket,
    reject401Fetcher,
    ownsActionVisit,
    reportAccountError,
    actionTopic,
    linuxDoTransport
  }: Pick<TopicActionsRuntime, 'linuxDoUserAgent' | 'openLogin' | 'ensureWritableSession' | 'fetcher'> &
    Pick<TopicWriteControls, 'assertWritableTicket' | 'reject401Fetcher' | 'ownsActionVisit' | 'reportAccountError'> &
    Pick<TopicActionScope, 'actionTopic'> &
    Pick<TopicSiteRequests, 'linuxDoTransport'>,
  editor: Pick<Parameters<typeof linuxDoComposerServices>[0], 'getSignal' | 'loadPollCapabilities' | 'onError'>
) {
  const actionSource = actionTopic.source;
  const privateMessage = !!(actionTopic.isPrivateMessage || actionTopic.privateMessageScope);
  const onLoadYaohuoEmoji = useCallback(
    (category: string, signal?: AbortSignal) => loadYaohuoEmoji(category, fetcher, signal),
    [fetcher]
  );

  const onLoadYaohuoMentions = useCallback(
    async (query: string, signal?: AbortSignal) => {
      const ticket = await ensureWritableSession('yaohuo');
      try {
        const result = await loadYaohuoMentions(
          query,
          withRequestBeforeSend(reject401Fetcher, () => assertWritableTicket(ticket)),
          signal
        );
        assertWritableTicket(ticket);
        return result;
      } catch (error) {
        reportAccountError(error, ticket);
        throw error;
      }
    },
    [assertWritableTicket, reject401Fetcher, ensureWritableSession, reportAccountError]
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
      const trace = beginDiagnosticTrace('reply', operation, { source: actionSource });
      if (actionSource !== 'linuxdo') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        throw new Error('当前入口不支持 LinuxDo 模板');
      }
      let ticket: WritableSessionTicket | undefined;
      try {
        const owner = await ensureWritableSession('linuxdo');
        ticket = owner;
        const assertOwner = () => assertWritableTicket(owner);
        assertOwner();
        const { fetcher, route } = linuxDoTransport(trace, privateMessage);
        const result = await request({
          fetcher: write ? withRequestBeforeSend(fetcher, assertOwner) : withFetchGuard(fetcher, assertOwner),
          userAgent: linuxDoUserAgent()
        });
        if (!write) route?.assertCurrent();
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
        reportAccountError(error, ticket, trace);
        if (!image && isLoginRequiredError(error) && ownsActionVisit()) openLogin('linuxdo', errorMessage(error));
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
      linuxDoTransport,
      privateMessage,
      ownsActionVisit,
      ensureWritableSession,
      linuxDoUserAgent,
      reportAccountError,
      openLogin
    ]
  );

  return {
    linuxDoEditor: linuxDoComposerServices({
      ...editor,
      isCurrent: ownsActionVisit,
      resolveUpload: (shortUrl, signal) =>
        runDiscourseEditorRequest('image-load', (options) => fetchLinuxDoUploadUrl({ ...options, signal, shortUrl })),
      loadTemplates: (signal) =>
        runDiscourseEditorRequest(
          'load-templates',
          (options) => fetchLinuxDoTemplates({ ...options, signal }),
          (items) => items.length
        ),
      useTemplate: (id, signal) =>
        runDiscourseEditorRequest('use-template', (options) => recordLinuxDoTemplateUse({ ...options, signal, id }))
    }),
    yaohuoEditor: { onLoadYaohuoEmoji, onLoadYaohuoMentions }
  };
}
