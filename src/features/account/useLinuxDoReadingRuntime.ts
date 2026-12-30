import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { isConfirmedSession, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { LinuxDoReadingRecovery, RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { createDiscourseReadingRuntime } from '@/sources/discourseReadingRuntime';
import { createLinuxDoReadingSender } from '@/sources/readingDelivery';
import type { Fetcher } from '@/platform/network/request';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type ReadingSnapshot = SessionRuntimeSnapshot & { readRecheckPending: boolean };
function readingPaused(snapshot: ReadingSnapshot) {
  return snapshot.sessionTransitionPending || snapshot.readRecheckPending;
}

export function useLinuxDoReadingRuntime({
  appActive,
  verificationVisible,
  fetcher,
  snapshot,
  getReadingOrigin,
  userAgent,
  onSessionExpired,
  requestAccountRecheck,
  requestVerification
}: {
  appActive: boolean;
  verificationVisible: boolean;
  fetcher: Fetcher;
  snapshot: () => ReadingSnapshot;
  getReadingOrigin?: () => object | null;
  userAgent: () => string;
  onSessionExpired: (epoch: number) => void;
  requestAccountRecheck: RequestAccountRecheck;
  requestVerification: (recovery: LinuxDoReadingRecovery) => void;
}) {
  const queryClient = useQueryClient();
  const dependencies = useCommittedRef({
    fetcher,
    snapshot,
    getReadingOrigin,
    userAgent,
    onSessionExpired,
    requestAccountRecheck,
    requestVerification
  });
  const createResources = useCallback(() => {
    const lifetime = new AbortController();
    const scope = () => {
      const value = dependencies.current.snapshot();
      return isConfirmedSession(value) && value.identityKey ? `${value.identityKey}:${value.sessionEpoch}` : null;
    };
    const send = createLinuxDoReadingSender({
      fetcher: (input, init) => dependencies.current.fetcher(input, init),
      scope: () => (readingPaused(dependencies.current.snapshot()) ? null : scope()),
      userAgent: () => dependencies.current.userAgent()
    });
    const runtime = createDiscourseReadingRuntime({
      queryClient,
      scope,
      getReadingOrigin: () => dependencies.current.getReadingOrigin?.(),
      onVerificationRequired: (recovery) => dependencies.current.requestVerification(recovery),
      send: async (batch, identity, signal, context) => {
        const { beforePost, ...diagnostics } = context;
        const trace = beginDiagnosticTrace('source', 'reading-timings', {
          source: 'linuxdo',
          ...diagnostics,
          isRecovery: context.recovery
        });
        try {
          await send(batch, identity, signal, trace, context.recovery, beforePost);
          finishDiagnosticTrace(trace, 'success');
        } catch (error) {
          const cf = error as {
            status?: number;
            retryAfterMs?: number;
            hasCfMitigatedChallenge?: boolean;
            hasCfChallengeBody?: boolean;
            cfRay?: string;
          };
          finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
            reason: normalizeDiagnosticReason(error),
            status: cf.status,
            retryAfterMs: cf.retryAfterMs,
            hasCfMitigatedChallenge: cf.hasCfMitigatedChallenge,
            hasCfChallengeBody: cf.hasCfChallengeBody,
            cfRay: cf.cfRay
          });
          if (!lifetime.signal.aborted && scope() === identity) {
            const failure = error as { status?: number; reason?: string };
            const current = dependencies.current;
            if (failure?.status === 401 && failure.reason !== 'cloudflare')
              current.onSessionExpired(current.snapshot().sessionEpoch);
            else if (failure?.reason === 'account-recheck-required')
              current.requestAccountRecheck('linuxdo', current.snapshot().sessionEpoch, trace.traceId);
          }
          throw error;
        }
      }
    });
    return { lifetime, queryClient, runtime };
  }, [dependencies, queryClient]);
  const [resources, setResources] = useState(createResources);
  if (resources.queryClient !== queryClient) setResources(createResources());
  const { runtime } = resources;
  useLayoutEffect(() => {
    if (resources.lifetime.signal.aborted) {
      setResources(createResources());
      return;
    }
    return () => {
      resources.lifetime.abort();
      resources.runtime.dispose();
    };
  }, [createResources, resources]);
  useLayoutEffect(() => {
    // Account/source refs are committed before this hook; render-time snapshots may still be stale.
    runtime.sessionChanged();
  });
  const canRead = appActive && !verificationVisible && !readingPaused(snapshot());
  useLayoutEffect(() => runtime.setAppActive(appActive), [appActive, runtime]);
  useEffect(() => {
    runtime.foreground(canRead);
  }, [canRead, runtime]);
  return runtime;
}
