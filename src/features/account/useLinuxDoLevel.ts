import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/platform/network/errors';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { withoutConnectProgress } from '@/domain/forum/discourseLevel';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type LinuxDoLevelRequest = { plan: ForumReadPlan } & (
  { kind: 'command'; resolve: (completed: boolean) => void } | { kind: 'verification'; recovery: ReadRecovery }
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
  notify,
  linuxDoLevelPlan,
  moreSectionActive,
  showLinuxDoVerification,
  showConnectVerification,
  readGateway
}: {
  isAccountCenterFocused: () => boolean;
  notify: (message: string) => void;
  linuxDoLevelPlan: ForumReadPlan;
  moreSectionActive: boolean;
  showConnectVerification: (recovery: ReadRecovery) => boolean;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  readGateway: Pick<ReadGateway, 'getLinuxDoLevelProfile' | 'getReadPlan'>;
}) {
  const queryClient = useQueryClient();
  const [linuxDoLevelRequest, setLinuxDoLevelRequest] = useState<LinuxDoLevelRequest | null>(null);
  const linuxDoLevelRequestRef = useRef<LinuxDoLevelRequest | null>(null);
  const moreSectionActiveRef = useCommittedRef(moreSectionActive);

  const levelAllowed = linuxDoLevelPlan.state === 'ready';
  const pendingVerification =
    linuxDoLevelRequest?.kind === 'verification' && waitingForIdentity(linuxDoLevelRequest.plan, linuxDoLevelPlan)
      ? linuxDoLevelRequest.recovery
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
      (!moreSectionActive ||
        (!sameReadAccess(request.plan, linuxDoLevelPlan) &&
          !(request.kind === 'verification' && waitingForIdentity(request.plan, linuxDoLevelPlan))))
    ) {
      cancelLinuxDoLevelRequest();
    }
  }, [cancelLinuxDoLevelRequest, linuxDoLevelPlan, moreSectionActive]);

  useEffect(() => {
    if (levelAllowed || pendingVerification) return;
    const queryKey = forumQueryKeys.levelProfilePrefix('linuxdo');
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }, [levelAllowed, pendingVerification, queryClient]);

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
    if (!moreSectionActiveRef.current || !sameReadAccess(command.plan, readGateway.getReadPlan('linuxdo', 'level'))) {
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
    if ((!connectChallenge && !isLinuxDoCloudflareError(linuxDoLevelQuery.error)) || !isAccountCenterFocused()) {
      finishLinuxDoLevelRequest();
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
      plan: command.plan
    };
    linuxDoLevelRequestRef.current = request;
    setLinuxDoLevelRequest(request);
    let showing: ReturnType<typeof showLinuxDoVerification>;
    try {
      showing = connectChallenge
        ? showConnectVerification(recovery)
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
    moreSectionActiveRef,
    notify,
    queryClient,
    readGateway,
    showConnectVerification,
    showLinuxDoVerification
  ]);

  const refreshLinuxDoLevel = useCallback(() => {
    if (
      !levelAllowed ||
      !sameReadAccess(linuxDoLevelPlan, readGateway.getReadPlan('linuxdo', 'level')) ||
      !moreSectionActiveRef.current ||
      linuxDoLevelRequestRef.current ||
      !isAccountCenterFocused()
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
        plan: linuxDoLevelPlan,
        resolve
      };
      linuxDoLevelRequestRef.current = request;
      setLinuxDoLevelRequest(request);
    });
  }, [
    isAccountCenterFocused,
    levelAllowed,
    linuxDoLevelPlan,
    linuxDoLevelQueryKey,
    moreSectionActiveRef,
    queryClient,
    readGateway
  ]);

  const cachedProfile = levelAllowed
    ? linuxDoLevelQuery.data
    : pendingVerification
      ? queryClient.getQueryData<NonNullable<typeof linuxDoLevelQuery.data>>(pendingVerification.queryKey)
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

  const resetLinuxDoLevelState = useCallback(() => {
    cancelLinuxDoLevelRequest();
    queryClient.removeQueries({ queryKey: forumQueryKeys.levelProfilePrefix('linuxdo') });
  }, [cancelLinuxDoLevelRequest, queryClient]);

  return {
    resetLinuxDoLevelState,
    level: {
      linuxDoLevelBusy: levelAllowed && linuxDoLevelQuery.isFetching,
      linuxDoLevelError: levelError,
      linuxDoLevelProfile: levelProfile,
      refreshLinuxDoLevel
    }
  };
}
