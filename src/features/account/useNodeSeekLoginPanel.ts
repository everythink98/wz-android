import { useCallback, useEffect, useState } from 'react';
import { type WebViewMessageEvent } from 'react-native-webview';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { errorMessage } from '@/platform/network/errors';
import { shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';
import type { LoginWebViewFailureReason } from './credentialDiagnostics';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { createNodeSeekLoginPanelDiagnostics, type LoginTransportState } from './loginPanelDiagnostics';

const NODESEEK_MESSAGE_HOSTS = ['nodeseek.com'];

export function useNodeSeekLoginPanel({
  commitNodeSeekWebViewUserAgent,
  nodeSeekPanelGeneration,
  notify,
  onLoginWebViewFailure,
  reconcileAccountStatus
}: {
  commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
  nodeSeekPanelGeneration: number | undefined;
  notify: (message: string) => void;
  onLoginWebViewFailure: (site: 'nodeseek', attempt: number, reason: LoginWebViewFailureReason) => void;
  reconcileAccountStatus: (
    source: 'nodeseek',
    options: { publishAnonymous: boolean; isCurrent(): boolean; surfaceGeneration: number }
  ) => Promise<AccountReconcileResult>;
}) {
  const [loginDiagnostics] = useState(createNodeSeekLoginPanelDiagnostics);
  useEffect(() => {
    loginDiagnostics.observePanel(nodeSeekPanelGeneration);
  }, [loginDiagnostics, nodeSeekPanelGeneration]);

  const recordNodeSeekLoginWebViewState = useCallback(
    (state: LoginTransportState, attempt = 0) => {
      if (nodeSeekPanelGeneration === undefined) return;
      loginDiagnostics.recordWebView(nodeSeekPanelGeneration, state, attempt, onLoginWebViewFailure);
    },
    [loginDiagnostics, nodeSeekPanelGeneration, onLoginWebViewFailure]
  );

  const handleLoginMessage = useCallback(
    (event: WebViewMessageEvent) => {
      if (nodeSeekPanelGeneration === undefined) return;
      try {
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          userAgent?: string;
        };
        if (
          data.type !== 'nodeseek-login' ||
          !shouldOpenLoginWebViewUrl(event.nativeEvent.url, NODESEEK_MESSAGE_HOSTS)
        ) {
          return;
        }
        const trace = loginDiagnostics.currentTrace(nodeSeekPanelGeneration, 'open');
        markDiagnosticStage(trace, 'parse', {
          source: 'nodeseek',
          messageRecognized: true,
          userAgentSource: typeof data.userAgent === 'string' ? 'webview' : 'default'
        });
        const userAgent = sanitizeWebViewUserAgent(data.userAgent);
        if (userAgent) {
          commitNodeSeekWebViewUserAgent(userAgent);
        }
      } catch {
        // Ignore unrelated page messages.
      }
    },
    [commitNodeSeekWebViewUserAgent, loginDiagnostics, nodeSeekPanelGeneration]
  );

  const checkNodeSeekAccount = useCallback(
    async (isCurrent: () => boolean, recoveringRead = false) => {
      if (nodeSeekPanelGeneration === undefined || !isCurrent()) return { status: 'stale' } as const;
      const trace = loginDiagnostics.currentTrace(nodeSeekPanelGeneration, 'manual');
      try {
        const result = await reconcileAccountStatus('nodeseek', {
          publishAnonymous: recoveringRead,
          isCurrent,
          surfaceGeneration: nodeSeekPanelGeneration
        });
        if (!isCurrent() || result.status === 'stale') {
          loginDiagnostics.finish(trace, 'stale', { reason: 'stale' });
          return { status: 'stale' } as const;
        }
        if (result.status === 'unknown') {
          notify(result.error || 'NodeSeek登录状态暂时无法确认，请重试。');
          loginDiagnostics.finish(trace, 'failure', { reason: 'unknown' });
          return result;
        }
        if (result.status === 'anonymous') {
          if (!recoveringRead) notify('NodeSeek当前未登录。');
          loginDiagnostics.finish(
            trace,
            recoveringRead ? 'success' : 'blocked',
            recoveringRead ? {} : { reason: 'login_required' }
          );
          return result;
        }
        notify('已确认 NodeSeek当前账号。');
        loginDiagnostics.finish(trace, 'success', {
          identityChanged: result.status === 'changed'
        });
        return result;
      } catch (error) {
        if (!isCurrent()) {
          loginDiagnostics.finish(trace, 'stale', { reason: 'stale' });
          return { status: 'stale' } as const;
        }
        const message = errorMessage(error);
        notify(message);
        loginDiagnostics.finish(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        return { status: 'unknown', error: message } as const;
      }
    },
    [loginDiagnostics, nodeSeekPanelGeneration, notify, reconcileAccountStatus]
  );

  return {
    checkNodeSeekAccount,
    handleLoginMessage,
    recordNodeSeekLoginWebViewState
  };
}
