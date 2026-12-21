import { useCallback, useEffect, useRef } from 'react';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { isCancelledError } from '@tanstack/react-query';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import type { Source } from '@/domain/forum/sourceCatalog';
import {
  type createAuthSurfaceRegistry,
  hasOpenAuthDocument,
  openSurfacePreparation
} from '@/domain/session/authSurfaceCoordinator';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';

export function useLinuxDoCookieBarrier({
  releaseDocuments,
  linuxDoSourceEnabled,
  hasCommittedSourceSettings,
  registry,
  authSurfaceLifetimeRef,
  getVisibleContentSources,
  linuxDoCookies,
  isLoggingOut,
  notifyRef,
  cancelLinuxDoBrowserHandoff
}: {
  releaseDocuments: (registry: ReturnType<typeof createAuthSurfaceRegistry>) => void;
  linuxDoSourceEnabled: boolean;
  hasCommittedSourceSettings: boolean;
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  authSurfaceLifetimeRef: { readonly current: AbortController };
  getVisibleContentSources: () => readonly Source[];
  linuxDoCookies: ReturnType<typeof createLinuxDoCookieHandoff>;
  isLoggingOut: (site: 'linuxdo') => boolean;
  notifyRef: { readonly current: (message: string) => void };
  cancelLinuxDoBrowserHandoff: () => void;
}) {
  const hasOpenLinuxDoSurface = useCallback(
    () => isLoggingOut('linuxdo') || hasOpenAuthDocument(registry, 'linuxdo'),
    [isLoggingOut, registry]
  );
  const setLinuxDoBarrier = useCallback(
    (
      blocked: boolean,
      reason: Parameters<typeof setLinuxDoCookieResponseBarrier>[1],
      {
        generation = linuxDoCookies.barrierGeneration,
        surfaceGeneration = registry.generation,
        parentTraceId
      }: { generation?: number; surfaceGeneration?: number; parentTraceId?: string } = {}
    ) => {
      const owner = authSurfaceLifetimeRef.current.signal;
      const apply = (trigger: typeof reason) =>
        setLinuxDoCookieResponseBarrier(blocked, trigger, surfaceGeneration, undefined, parentTraceId);
      if (blocked) {
        // Startup can reassert the barrier for a surface whose pending preparation still owns it.
        if (reason !== 'startup' || !getVisibleContentSources().includes('linuxdo')) linuxDoCookies.invalidateBarrier();
        return apply(reason);
      }
      return linuxDoCookies.releaseBarrier({
        generation,
        reason,
        apply,
        isCurrent: () =>
          !owner.aborted &&
          authSurfaceLifetimeRef.current.signal === owner &&
          getVisibleContentSources().includes('linuxdo') &&
          linuxDoCookies.barrierGeneration === generation
      });
    },
    [authSurfaceLifetimeRef, getVisibleContentSources, linuxDoCookies, registry]
  );
  const handoffLinuxDoCookies = useCallback(
    (parentTraceId?: string): Promise<void> => {
      const surfaceGeneration = registry.generation;
      return linuxDoCookies.close((generation) =>
        setLinuxDoBarrier(!getVisibleContentSources().includes('linuxdo'), 'surface-close', {
          generation,
          surfaceGeneration,
          parentTraceId
        })
      );
    },
    [getVisibleContentSources, linuxDoCookies, registry, setLinuxDoBarrier]
  );
  const notifyLinuxDoHandoffError = useCallback(
    (error: unknown) => {
      if (!isCancelledError(error)) notifyRef.current('登录会话交接未完成，请刷新账号页面重试。');
    },
    [notifyRef]
  );
  const prepareLinuxDoCookieResponseBarrier = useCallback(() => {
    cancelLinuxDoBrowserHandoff();
    const surfaceGeneration = registry.generation;
    return linuxDoCookies.prepare({
      owner: authSurfaceLifetimeRef.current.signal,
      marker: openSurfacePreparation(registry, 'linuxdo')?.promise,
      ownerIsCurrent: (owner) => authSurfaceLifetimeRef.current.signal === owner,
      apply: () => setLinuxDoCookieResponseBarrier(true, 'surface-open', surfaceGeneration)
    });
  }, [authSurfaceLifetimeRef, cancelLinuxDoBrowserHandoff, linuxDoCookies, registry]);
  const previousLinuxDoSource = useRef<boolean | undefined>(undefined);
  const releaseDisabledSource = useLatestCallback(releaseDocuments);
  useEffect(() => {
    const owner = authSurfaceLifetimeRef.current.signal;
    const observation = new AbortController();
    if (!linuxDoSourceEnabled) {
      // Close reading and companion documents while they still own their handoffs.
      releaseDisabledSource(registry);
      cancelLinuxDoBrowserHandoff();
    }
    linuxDoCookies.cancelHandoff();
    const previous = previousLinuxDoSource.current;
    const reason = previous !== undefined && previous !== linuxDoSourceEnabled ? 'source-change' : 'startup';
    if (hasCommittedSourceSettings || previous !== undefined) previousLinuxDoSource.current = linuxDoSourceEnabled;
    const barrier = setLinuxDoBarrier(!linuxDoSourceEnabled || hasOpenLinuxDoSurface(), reason);
    const generation = linuxDoCookies.barrierGeneration;
    void barrier.catch((error) => {
      if (
        isCancelledError(error) ||
        observation.signal.aborted ||
        owner.aborted ||
        authSurfaceLifetimeRef.current.signal !== owner ||
        linuxDoCookies.barrierGeneration !== generation
      )
        return;
      notifyLinuxDoHandoffError(error);
    });
    return () => observation.abort();
  }, [
    linuxDoSourceEnabled,
    hasCommittedSourceSettings,
    releaseDisabledSource,
    registry,
    authSurfaceLifetimeRef,
    cancelLinuxDoBrowserHandoff,
    hasOpenLinuxDoSurface,
    linuxDoCookies,
    notifyLinuxDoHandoffError,
    setLinuxDoBarrier
  ]);

  return {
    hasOpenLinuxDoSurface,
    setLinuxDoBarrier,
    notifyLinuxDoHandoffError,
    handoffLinuxDoCookies,
    prepareLinuxDoCookieResponseBarrier
  };
}
