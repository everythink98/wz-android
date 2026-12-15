import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type WebView, type WebViewMessageEvent } from 'react-native-webview';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { errorMessage } from '@/platform/network/errors';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { withoutConnectProgress } from '@/domain/forum/discourseLevel';
import type { ReadGateway } from '@/sources/readGateway';
import type { Screen } from '@/ui/navigation/types';
import { sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { shouldOpenLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import type { LoginWebViewFailureReason } from './credentialDiagnostics';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { LinuxDoReadResumeOutcome, AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { createNodeSeekLoginPanelDiagnostics, type LoginTransportState } from './loginPanelDiagnostics';

const NODESEEK_MESSAGE_HOSTS = ['nodeseek.com'];

type Ref<T> = RefObject<T>;
export type LoginWebViewDiagnosticState = LoginTransportState;

type LinuxDoLevelRequest = { epoch: number; readPlanScope: string } & (
  { kind: 'command'; resolve: (completed: boolean) => void } | { kind: 'verification'; recovery: ReadRecovery }
);

function isVerificationPendingIdentity(
  request: LinuxDoLevelRequest | null,
  blockReason: string | undefined
): request is Extract<LinuxDoLevelRequest, { kind: 'verification' }> {
  return request?.kind === 'verification' && blockReason === 'identity-pending';
}

export function useAccountController({
  checkingRequestIdRef,
  clearLoginState,
  commitNodeSeekWebViewUserAgent,
  isAccountCenterFocused,
  sessionEpochs,
  nodeSeekLoginPanelRequestRef,
  notify,
  onLoginWebViewFailure,
  linuxDoLevelPlan,
  resetLinuxDoLevelState,
  resetLinuxDoWebView,
  reconcileAccountStatus,
  setChecking,
  screen,
  showLinuxDoVerification,
  showConnectVerification,
  readGateway,
  showLoginPanel,
  webViewRef
}: {
  checkingRequestIdRef: Ref<number>;
  clearLoginState: (site: 'linuxdo' | 'nodeseek') => Promise<boolean>;
  commitNodeSeekWebViewUserAgent: (userAgent: string) => void;
  isAccountCenterFocused?: () => boolean;
  sessionEpochs: ForumSessionEpochs;
  nodeSeekLoginPanelRequestRef: Ref<number>;
  notify: (message: string) => void;
  onLoginWebViewFailure: (site: 'nodeseek', attempt: number, reason: LoginWebViewFailureReason) => void;
  linuxDoLevelPlan: ForumReadPlan;
  resetLinuxDoLevelState: () => void;
  resetLinuxDoWebView: () => void;
  reconcileAccountStatus: (
    source: 'nodeseek',
    options?: { publishAnonymous?: boolean }
  ) => Promise<AccountReconcileResult>;
  setChecking: Dispatch<SetStateAction<boolean>>;
  screen: Screen;
  showConnectVerification?: (recovery: ReadRecovery) => boolean;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  readGateway: Pick<ReadGateway, 'getLinuxDoLevelProfile' | 'getReadPlan'>;
  showLoginPanel: boolean;
  webViewRef: Ref<WebView | null>;
}) {
  const queryClient = useQueryClient();
  const [loginDiagnostics] = useState(createNodeSeekLoginPanelDiagnostics);
  const [linuxDoLevelRequest, setLinuxDoLevelRequest] = useState<LinuxDoLevelRequest | null>(null);
  const linuxDoLevelRequestRef = useRef<LinuxDoLevelRequest | null>(null);
  const linuxDoLevelScreenRef = useRef(screen);
  useCommitRefValue(linuxDoLevelScreenRef, screen);

  const levelAllowed = linuxDoLevelPlan.state === 'ready';
  const levelBlockReason = linuxDoLevelPlan.state === 'blocked' ? linuxDoLevelPlan.reason : undefined;
  const linuxDoLevelQueryKey = forumQueryKeys.levelProfile({
    sessionEpochs,
    source: 'linuxdo',
    readPlanScope: linuxDoLevelPlan.cacheScope
  });
  const levelQueryOptions = {
    queryKey: linuxDoLevelQueryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readGateway.getLinuxDoLevelProfile({ source: 'linuxdo', signal }, { plan: linuxDoLevelPlan })
  };
  const linuxDoLevelQuery = useQuery({
    ...levelQueryOptions,
    enabled:
      levelAllowed &&
      screen === 'more' &&
      linuxDoLevelRequest?.kind === 'command' &&
      linuxDoLevelRequest.epoch === sessionEpochs.linuxdo &&
      linuxDoLevelRequest.readPlanScope === linuxDoLevelPlan.cacheScope,
    retryOnMount: false
  });

  const finishLinuxDoLevelRequest = useCallback(() => {
    linuxDoLevelRequestRef.current = null;
    setLinuxDoLevelRequest(null);
  }, []);

  const cancelLinuxDoLevelRequest = useCallback(() => {
    const request = linuxDoLevelRequestRef.current;
    finishLinuxDoLevelRequest();
    if (request?.kind === 'command') request.resolve(false);
    void queryClient.cancelQueries({ queryKey: forumQueryKeys.levelProfilePrefix('linuxdo') });
  }, [finishLinuxDoLevelRequest, queryClient]);

  useEffect(() => () => cancelLinuxDoLevelRequest(), [cancelLinuxDoLevelRequest]);

  useEffect(() => {
    const request = linuxDoLevelRequestRef.current;
    if (
      request &&
      (screen !== 'more' ||
        request.epoch !== sessionEpochs.linuxdo ||
        (request.readPlanScope !== linuxDoLevelPlan.cacheScope &&
          !isVerificationPendingIdentity(request, levelBlockReason)))
    ) {
      cancelLinuxDoLevelRequest();
    }
  }, [cancelLinuxDoLevelRequest, levelBlockReason, linuxDoLevelPlan.cacheScope, screen, sessionEpochs.linuxdo]);

  useEffect(() => {
    if (levelAllowed || isVerificationPendingIdentity(linuxDoLevelRequest, levelBlockReason)) return;
    const queryKey = forumQueryKeys.levelProfilePrefix('linuxdo');
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }, [levelAllowed, levelBlockReason, linuxDoLevelRequest, queryClient]);

  useEffect(() => {
    const command = linuxDoLevelRequestRef.current;
    if (
      command?.kind !== 'command' ||
      command !== linuxDoLevelRequest ||
      linuxDoLevelQuery.isFetching ||
      linuxDoLevelQuery.status === 'pending'
    ) {
      return;
    }
    if (
      linuxDoLevelScreenRef.current !== 'more' ||
      readGateway.getReadPlan('linuxdo', 'level').cacheScope !== command.readPlanScope
    ) {
      cancelLinuxDoLevelRequest();
      return;
    }
    const connectChallenge = !linuxDoLevelQuery.error && linuxDoLevelQuery.data?.connectVerificationRequired === true;
    if (!linuxDoLevelQuery.error && !connectChallenge) {
      const completed = Boolean(linuxDoLevelQuery.data && !linuxDoLevelQuery.data.connectError);
      finishLinuxDoLevelRequest();
      if (completed) {
        notify('linux.do 等级已更新。');
      }
      command.resolve(completed);
      return;
    }
    command.resolve(false);
    if (
      (!connectChallenge && !isLinuxDoCloudflareError(linuxDoLevelQuery.error)) ||
      isAccountCenterFocused?.() === false
    ) {
      finishLinuxDoLevelRequest();
      return;
    }

    const ownsRecovery = () =>
      linuxDoLevelRequestRef.current?.kind === 'verification' && linuxDoLevelRequestRef.current.recovery === recovery;
    const isCurrent = () => {
      const plan = readGateway.getReadPlan('linuxdo', 'level');
      return (
        ownsRecovery() &&
        linuxDoLevelScreenRef.current === 'more' &&
        isAccountCenterFocused?.() !== false &&
        (plan.cacheScope === command.readPlanScope || (plan.state === 'blocked' && plan.reason === 'identity-pending'))
      );
    };
    const recovery: ReadRecovery = {
      queryKey: linuxDoLevelQueryKey,
      explicit: true,
      isCurrent,
      cancel: () => {
        if (ownsRecovery()) cancelLinuxDoLevelRequest();
      },
      resume: async (signal): Promise<LinuxDoReadResumeOutcome> => {
        const scopeIsReady = () =>
          !signal?.aborted &&
          isCurrent() &&
          readGateway.getReadPlan('linuxdo', 'level').cacheScope === command.readPlanScope;
        if (!scopeIsReady()) return 'stale';
        const cancelFetch = () => {
          void queryClient.cancelQueries({ queryKey: linuxDoLevelQueryKey, exact: true });
        };
        signal?.addEventListener('abort', cancelFetch, { once: true });
        try {
          const profile = await queryClient.fetchQuery({ ...levelQueryOptions, staleTime: 0 });
          if (!scopeIsReady()) return 'stale';
          finishLinuxDoLevelRequest();
          if (profile.connectVerificationRequired) return 'verification-required';
          if (profile.connectError) return 'failed';
          notify('linux.do 等级已更新。');
          return 'completed';
        } catch (error) {
          if (!scopeIsReady()) return 'stale';
          if (isLinuxDoCloudflareError(error)) return 'verification-required';
          finishLinuxDoLevelRequest();
          return sourceReadRecoveryOutcome('linuxdo', error);
        } finally {
          signal?.removeEventListener('abort', cancelFetch);
        }
      }
    };
    const request: LinuxDoLevelRequest = {
      kind: 'verification',
      recovery,
      epoch: command.epoch,
      readPlanScope: command.readPlanScope
    };
    linuxDoLevelRequestRef.current = request;
    setLinuxDoLevelRequest(request);
    let showing: ReturnType<typeof showLinuxDoVerification>;
    try {
      showing = connectChallenge
        ? (showConnectVerification?.(recovery) ?? false)
        : showLinuxDoVerification('linux.do 等级读取需要完成 Cloudflare 验证', recovery);
    } catch {
      cancelLinuxDoLevelRequest();
      return;
    }
    void Promise.resolve(showing).then(
      (accepted) => {
        if (accepted === false && linuxDoLevelRequestRef.current === request) {
          cancelLinuxDoLevelRequest();
        }
      },
      () => {
        if (linuxDoLevelRequestRef.current === request) {
          cancelLinuxDoLevelRequest();
        }
      }
    );
  }, [
    cancelLinuxDoLevelRequest,
    finishLinuxDoLevelRequest,
    isAccountCenterFocused,
    levelQueryOptions,
    linuxDoLevelQuery.data,
    linuxDoLevelQuery.error,
    linuxDoLevelQuery.isFetching,
    linuxDoLevelQuery.status,
    linuxDoLevelQueryKey,
    linuxDoLevelRequest,
    notify,
    queryClient,
    readGateway,
    showConnectVerification,
    showLinuxDoVerification
  ]);

  useEffect(() => {
    loginDiagnostics.observePanel(showLoginPanel, nodeSeekLoginPanelRequestRef.current);
  }, [loginDiagnostics, nodeSeekLoginPanelRequestRef, showLoginPanel]);

  const recordNodeSeekLoginWebViewState = useCallback(
    (state: LoginWebViewDiagnosticState, attempt = 0) =>
      loginDiagnostics.recordWebView(nodeSeekLoginPanelRequestRef.current, state, attempt, onLoginWebViewFailure),
    [loginDiagnostics, nodeSeekLoginPanelRequestRef, onLoginWebViewFailure]
  );

  const handleLoginMessage = useCallback(
    (event: WebViewMessageEvent) => {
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
        const trace = loginDiagnostics.currentTrace(nodeSeekLoginPanelRequestRef.current, 'open');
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
    [commitNodeSeekWebViewUserAgent, loginDiagnostics, nodeSeekLoginPanelRequestRef]
  );

  const checkNodeSeekAccount = useCallback(
    async (recoveringRead = false) => {
      const trace = loginDiagnostics.currentTrace(nodeSeekLoginPanelRequestRef.current, 'manual');
      const requestId = ++checkingRequestIdRef.current;
      setChecking(true);
      try {
        const result = await (recoveringRead
          ? reconcileAccountStatus('nodeseek', { publishAnonymous: true })
          : reconcileAccountStatus('nodeseek'));
        if (requestId !== checkingRequestIdRef.current || result.status === 'stale') {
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
        const message = errorMessage(error);
        if (requestId === checkingRequestIdRef.current) {
          notify(message);
          loginDiagnostics.finish(trace, 'failure', {
            reason: normalizeDiagnosticReason(error)
          });
        } else {
          loginDiagnostics.finish(trace, 'stale', { reason: 'stale' });
        }
        return { status: 'unknown', error: message } as const;
      } finally {
        if (requestId === checkingRequestIdRef.current) {
          setChecking(false);
        }
      }
    },
    [checkingRequestIdRef, loginDiagnostics, nodeSeekLoginPanelRequestRef, notify, reconcileAccountStatus, setChecking]
  );

  const clearLogin = useCallback(async () => {
    try {
      if (!(await clearLoginState('nodeseek'))) return;
      webViewRef.current?.reload();
      notify('已清除 NodeSeek 登录 Cookie，访问验证 Cookie 保持不变。');
    } catch (error) {
      notify(errorMessage(error));
    }
  }, [clearLoginState, notify, webViewRef]);

  const clearLinuxDoCookie = useCallback(async () => {
    try {
      if (!(await clearLoginState('linuxdo'))) return;
      resetLinuxDoLevelState();
      resetLinuxDoWebView();
      notify('已清除 linux.do 登录 Cookie，访问验证 Cookie 保持不变。');
    } catch (error) {
      notify(errorMessage(error));
    }
  }, [clearLoginState, notify, resetLinuxDoLevelState, resetLinuxDoWebView]);

  const refreshLinuxDoLevel = useCallback(() => {
    if (
      !levelAllowed ||
      readGateway.getReadPlan('linuxdo', 'level').cacheScope !== linuxDoLevelPlan.cacheScope ||
      linuxDoLevelScreenRef.current !== 'more' ||
      linuxDoLevelRequestRef.current ||
      isAccountCenterFocused?.() === false
    ) {
      return Promise.resolve(false);
    }
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: linuxDoLevelQueryKey,
      refetchType: 'none'
    });
    return new Promise<boolean>((resolve) => {
      const request: LinuxDoLevelRequest = {
        kind: 'command',
        epoch: sessionEpochs.linuxdo,
        readPlanScope: linuxDoLevelPlan.cacheScope,
        resolve
      };
      linuxDoLevelRequestRef.current = request;
      setLinuxDoLevelRequest(request);
    });
  }, [
    isAccountCenterFocused,
    levelAllowed,
    linuxDoLevelPlan.cacheScope,
    linuxDoLevelQueryKey,
    queryClient,
    readGateway,
    sessionEpochs.linuxdo
  ]);

  const cachedProfile = levelAllowed
    ? linuxDoLevelQuery.data
    : isVerificationPendingIdentity(linuxDoLevelRequest, levelBlockReason) &&
        linuxDoLevelRequest.epoch === sessionEpochs.linuxdo
      ? queryClient.getQueryData<NonNullable<typeof linuxDoLevelQuery.data>>(linuxDoLevelRequest.recovery.queryKey)
      : undefined;
  const queryError = levelAllowed ? linuxDoLevelQuery.error : null;
  const levelError = queryError
    ? isLinuxDoCloudflareError(queryError)
      ? 'linux.do 等级读取需要完成 Cloudflare 验证'
      : errorMessage(queryError)
    : (cachedProfile?.connectError ?? '');
  const levelProfile =
    queryError && cachedProfile?.source === 'connect'
      ? withoutConnectProgress(cachedProfile, levelError)
      : (cachedProfile ?? null);

  return {
    checkNodeSeekAccount,
    clearLinuxDoCookie,
    clearLogin,
    handleLoginMessage,
    recordNodeSeekLoginWebViewState,
    linuxDoLevelBusy: levelAllowed && linuxDoLevelQuery.isFetching,
    linuxDoLevelError: levelError,
    linuxDoLevelProfile: levelProfile,
    refreshLinuxDoLevel
  };
}
