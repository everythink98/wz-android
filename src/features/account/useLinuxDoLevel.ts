import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/platform/network/errors';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { withoutConnectProgress } from '@/domain/forum/discourseLevel';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/forum/readRecovery';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type LinuxDoLevelRequest = { plan: ForumReadPlan } & (
  | { kind: 'command'; resolve: (completed: boolean) => void }
  | { kind: 'verification'; recovery: ReadRecovery }
  | { kind: 'connect-handoff' }
  | { kind: 'handoff-failed' }
  | { kind: 'reconciling' }
);

function waitingForIdentity(original: ForumReadPlan, current: ForumReadPlan) {
  return (
    original.sessionEpoch === current.sessionEpoch &&
    current.state === 'blocked' &&
    current.reason === 'identity-pending'
  );
}

export function useLinuxDoLevel({
  isAccountCenterFocused,
  subscribeNavigation,
  notify,
  linuxDoLevelPlan,
  moreSectionActive,
  forumVerificationActive,
  showLinuxDoVerification,
  showConnectVerification,
  reconcileAccount,
  readGateway
}: {
  isAccountCenterFocused: () => boolean;
  subscribeNavigation: (listener: () => void) => () => void;
  notify: (message: string) => void;
  linuxDoLevelPlan: ForumReadPlan;
  moreSectionActive: boolean;
  forumVerificationActive: boolean;
  showConnectVerification: (recovery: ReadRecovery, onHandoffFailure: () => void) => boolean;
  reconcileAccount: () => Promise<AccountReconcileResult>;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  readGateway: Pick<ReadGateway, 'getLinuxDoLevelProfile' | 'getReadPlan'>;
}) {
  const queryClient = useQueryClient();
  const [linuxDoLevelRequest, updateRequest] = useState<LinuxDoLevelRequest | null>(null);
  const linuxDoLevelRequestRef = useRef<LinuxDoLevelRequest | null>(null);
  const reconcile = useLatestCallback(reconcileAccount);
  const setLinuxDoLevelRequest = useCallback((request: LinuxDoLevelRequest | null) => {
    linuxDoLevelRequestRef.current = request;
    updateRequest(request);
  }, []);
  const moreSectionActiveRef = useCommittedRef(moreSectionActive);

  const levelAllowed = linuxDoLevelPlan.state === 'ready';
  const pendingVerification =
    (linuxDoLevelRequest?.kind === 'verification' || linuxDoLevelRequest?.kind === 'reconciling') &&
    waitingForIdentity(linuxDoLevelRequest.plan, linuxDoLevelPlan)
      ? linuxDoLevelRequest
      : undefined;
  const levelQueryOptions = useMemo(
    () => ({
      queryKey: forumQueryKeys.levelProfile(linuxDoLevelPlan),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readGateway.getLinuxDoLevelProfile({ source: 'linuxdo', signal }, { plan: linuxDoLevelPlan })
    }),
    [linuxDoLevelPlan, readGateway]
  );
  const linuxDoLevelQueryKey = levelQueryOptions.queryKey;
  const linuxDoLevelQuery = useQuery({
    ...levelQueryOptions,
    enabled:
      levelAllowed &&
      moreSectionActive &&
      linuxDoLevelRequest?.kind === 'command' &&
      sameReadAccess(linuxDoLevelRequest.plan, linuxDoLevelPlan),
    retryOnMount: false
  });

  const cancelLinuxDoLevelRequest = useCallback(() => {
    const request = linuxDoLevelRequestRef.current;
    setLinuxDoLevelRequest(null);
    if (request?.kind === 'command') request.resolve(false);
    void queryClient.cancelQueries({ queryKey: forumQueryKeys.levelProfilePrefix('linuxdo') });
  }, [setLinuxDoLevelRequest, queryClient]);

  useEffect(() => () => cancelLinuxDoLevelRequest(), [cancelLinuxDoLevelRequest]);

  // More also owns screens such as Network Settings. Observe every departure,
  // including a return to the same tab key before the next render.
  useLayoutEffect(
    () =>
      subscribeNavigation(() => {
        if (linuxDoLevelRequestRef.current && !isAccountCenterFocused()) cancelLinuxDoLevelRequest();
      }),
    [cancelLinuxDoLevelRequest, isAccountCenterFocused, subscribeNavigation]
  );

  useEffect(() => {
    const request = linuxDoLevelRequestRef.current;
    if (
      request &&
      (!moreSectionActive || (!sameReadAccess(request.plan, linuxDoLevelPlan) && request !== pendingVerification))
    ) {
      cancelLinuxDoLevelRequest();
    }
  }, [cancelLinuxDoLevelRequest, linuxDoLevelPlan, moreSectionActive, pendingVerification]);

  useEffect(() => {
    if (levelAllowed || pendingVerification) return;
    const queryKey = forumQueryKeys.levelProfilePrefix('linuxdo');
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }, [levelAllowed, pendingVerification, queryClient]);

  useEffect(() => {
    const command = linuxDoLevelRequestRef.current;
    if (
      !command ||
      (command.kind !== 'command' && command.kind !== 'connect-handoff') ||
      command !== linuxDoLevelRequest ||
      (command.kind === 'connect-handoff'
        ? forumVerificationActive
        : linuxDoLevelQuery.isFetching || linuxDoLevelQuery.status === 'pending')
    ) {
      return;
    }
    if (!moreSectionActiveRef.current || !sameReadAccess(command.plan, readGateway.getReadPlan('linuxdo', 'level'))) {
      cancelLinuxDoLevelRequest();
      return;
    }
    const connectChallenge =
      command.kind === 'connect-handoff' ||
      (!linuxDoLevelQuery.error && linuxDoLevelQuery.data?.connectVerificationRequired === true);
    if (command.kind === 'command' && !linuxDoLevelQuery.error && !connectChallenge) {
      const completed = Boolean(linuxDoLevelQuery.data && !linuxDoLevelQuery.data.connectError);
      setLinuxDoLevelRequest(null);
      if (completed) {
        notify('linux.do 等级已更新。');
      }
      command.resolve(completed);
      return;
    }
    if (command.kind === 'command') command.resolve(false);
    if ((!connectChallenge && !isLinuxDoCloudflareError(linuxDoLevelQuery.error)) || !isAccountCenterFocused()) {
      setLinuxDoLevelRequest(null);
      return;
    }

    const ownsRecovery = () =>
      linuxDoLevelRequestRef.current?.kind === 'verification' && linuxDoLevelRequestRef.current.recovery === recovery;
    const ownsLevel = (allowPending: boolean) => {
      const plan = readGateway.getReadPlan('linuxdo', 'level');
      return (
        ownsRecovery() &&
        moreSectionActiveRef.current &&
        isAccountCenterFocused() &&
        (sameReadAccess(command.plan, plan) || (allowPending && waitingForIdentity(command.plan, plan)))
      );
    };
    const recovery: ReadRecovery = {
      queryKey: linuxDoLevelQueryKey,
      explicit: true,
      isCurrent: () => ownsLevel(true),
      cancel: () => {
        if (ownsRecovery()) cancelLinuxDoLevelRequest();
      },
      resume: async (signal): Promise<ReadResumeOutcome> => {
        const scopeIsReady = () => !signal?.aborted && ownsLevel(false);
        if (!scopeIsReady()) return 'stale';
        const cancelFetch = () => {
          void queryClient.cancelQueries({ queryKey: linuxDoLevelQueryKey, exact: true });
        };
        signal?.addEventListener('abort', cancelFetch, { once: true });
        try {
          const profile = await queryClient.fetchQuery({ ...levelQueryOptions, staleTime: 0 });
          if (!scopeIsReady()) return 'stale';
          if (profile.connectVerificationRequired && !connectChallenge) {
            // The forum read succeeded. Wait for its panel to close before opening Connect.
            setLinuxDoLevelRequest({ kind: 'connect-handoff', plan: command.plan });
            return 'completed';
          }
          setLinuxDoLevelRequest(null);
          if (profile.connectVerificationRequired) return 'verification-required';
          if (profile.connectError) return 'failed';
          notify('linux.do 等级已更新。');
          return 'completed';
        } catch (error) {
          if (!scopeIsReady()) return 'stale';
          if (isLinuxDoCloudflareError(error)) return 'verification-required';
          setLinuxDoLevelRequest(null);
          return sourceReadRecoveryOutcome('linuxdo', error);
        } finally {
          signal?.removeEventListener('abort', cancelFetch);
        }
      }
    };
    const request: LinuxDoLevelRequest = {
      kind: 'verification',
      recovery,
      plan: command.plan
    };
    setLinuxDoLevelRequest(request);
    let showing: ReturnType<typeof showLinuxDoVerification>;
    try {
      showing = connectChallenge
        ? showConnectVerification(recovery, () => {
            if (!ownsLevel(true)) return;
            setLinuxDoLevelRequest({ kind: 'handoff-failed', plan: command.plan });
          })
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
    setLinuxDoLevelRequest,
    forumVerificationActive,
    isAccountCenterFocused,
    levelQueryOptions,
    linuxDoLevelQuery.data,
    linuxDoLevelQuery.error,
    linuxDoLevelQuery.isFetching,
    linuxDoLevelQuery.status,
    linuxDoLevelQueryKey,
    linuxDoLevelRequest,
    moreSectionActiveRef,
    notify,
    queryClient,
    readGateway,
    showConnectVerification,
    showLinuxDoVerification
  ]);

  const refreshLinuxDoLevel = useCallback(async () => {
    const current = () =>
      levelAllowed &&
      sameReadAccess(linuxDoLevelPlan, readGateway.getReadPlan('linuxdo', 'level')) &&
      moreSectionActiveRef.current &&
      isAccountCenterFocused();
    const previous = linuxDoLevelRequestRef.current;
    if (!current() || (previous && previous.kind !== 'handoff-failed')) return false;
    if (previous) {
      if (!sameReadAccess(previous.plan, linuxDoLevelPlan)) return false;
      const checking = { kind: 'reconciling' as const, plan: previous.plan };
      setLinuxDoLevelRequest(checking);
      const result = await reconcile().catch(() => undefined);
      if (linuxDoLevelRequestRef.current !== checking) return false;
      if (!current()) {
        setLinuxDoLevelRequest(null);
        return false;
      }
      if (result?.status !== 'same') {
        setLinuxDoLevelRequest(previous);
        return false;
      }
    }
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: linuxDoLevelQueryKey,
      refetchType: 'none'
    });
    return new Promise<boolean>((resolve) => {
      setLinuxDoLevelRequest({
        kind: 'command',
        plan: linuxDoLevelPlan,
        resolve
      });
    });
  }, [
    setLinuxDoLevelRequest,
    isAccountCenterFocused,
    levelAllowed,
    linuxDoLevelPlan,
    linuxDoLevelQueryKey,
    moreSectionActiveRef,
    queryClient,
    reconcile,
    readGateway
  ]);

  const cachedProfile = levelAllowed
    ? linuxDoLevelQuery.data
    : pendingVerification
      ? queryClient.getQueryData<NonNullable<typeof linuxDoLevelQuery.data>>(
          forumQueryKeys.levelProfile(pendingVerification.plan)
        )
      : undefined;
  const queryError = levelAllowed ? linuxDoLevelQuery.error : null;
  const handoffFailed =
    linuxDoLevelRequest?.kind === 'handoff-failed' && sameReadAccess(linuxDoLevelRequest.plan, linuxDoLevelPlan);
  const levelError = handoffFailed
    ? '验证会话交接未完成，请重试等级。'
    : queryError
      ? isLinuxDoCloudflareError(queryError)
        ? 'linux.do 等级读取需要完成 Cloudflare 验证'
        : errorMessage(queryError)
      : (cachedProfile?.connectError ?? '');
  const levelProfile =
    queryError && cachedProfile?.source === 'connect'
      ? withoutConnectProgress(cachedProfile, levelError)
      : (cachedProfile ?? null);

  const resetLinuxDoLevelState = useCallback(() => {
    cancelLinuxDoLevelRequest();
    queryClient.removeQueries({ queryKey: forumQueryKeys.levelProfilePrefix('linuxdo') });
  }, [cancelLinuxDoLevelRequest, queryClient]);

  return {
    resetLinuxDoLevelState,
    level: {
      linuxDoLevelBusy: linuxDoLevelRequest?.kind === 'reconciling' || (levelAllowed && linuxDoLevelQuery.isFetching),
      linuxDoLevelError: levelError,
      linuxDoLevelProfile: levelProfile,
      refreshLinuxDoLevel
    }
  };
}
