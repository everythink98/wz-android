import { hashKey } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import { linuxDoReadDecision, resumeVerifiedRead, sameRecoveryScope, type RecoveryScope } from './verificationRecovery';
import { diagnosticUserAgentHash } from '@/platform/android/userAgent';
import { errorMessage } from '@/platform/network/errors';
import type { SiteSessionEvent } from '@/domain/session/siteSessionState';
import type { LoginWebViewFailureReason } from './credentialDiagnostics';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticOutcome,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { shouldOpenLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import { parseLinuxDoWebViewMessage, parseTrustedLinuxDoPathname } from '@/platform/network/loginWebViewScripts';
import { startCloudflareEgressProbe } from '@/platform/network/cloudflareEgressDiagnostics';
import {
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from '@/platform/network/linuxDoLoginInitialization';
import type { Fetcher } from '@/platform/network/request';
import { getQueryEntry } from '@/platform/query/queryEntry';
import { appQueryClient } from '@/platform/query/serverState';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRecovery, LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';

import { createLinuxDoCloseHandoff } from './linuxDoCloseHandoff';

type Ref<T> = RefObject<T>;
type AutoCheckReason = NonNullable<DiagnosticFields['autoCheckReason']>;

type PostChallengePhase = 'armed' | 'waiting' | 'consumed';

type PostChallengeCheck =
  | { phase: 'unarmed' }
  | {
      phase: PostChallengePhase;
      webViewKey: number;
      generation: number;
      scope: LinuxDoRecoveryScope;
      expectedPathname?: string;
      waitToken: number;
    };

type ObservedLinuxDoPage = LinuxDoLoginPage & {
  documentInstance: string;
  documentClock: number;
  pathname: string;
  at: number;
};

type LinuxDoDocumentState = {
  automatic: PostChallengeCheck;
  mainSiteEntered: boolean;
  page: ObservedLinuxDoPage | null;
  probe:
    | { phase: 'empty' }
    | {
        phase: 'active' | 'stopped';
        documentKey: string;
        documentInstance: string;
        documentClock: number;
        probe: ReturnType<typeof startCloudflareEgressProbe>;
      };
  retiredDocumentInstances: Set<string>;
};

function queryUpdateStamp(query: { state: { errorUpdateCount: number; dataUpdateCount?: number } }) {
  return `${query.state.errorUpdateCount}:${query.state.dataUpdateCount ?? 0}`;
}

function createRecoveryCancellations() {
  return {
    targets: new WeakSet<LinuxDoVerificationRecovery>(),
    dismissedGroups: new WeakSet<object>(),
    dismissedQueries: new WeakMap<object, string>()
  };
}

const CHECKPOINT_REVOCATION_REASONS: Record<NonNullable<DiagnosticFields['egressCheckpoint']>, AutoCheckReason> = {
  close: 'revoked-close',
  unmount: 'revoked-close',
  refresh: 'revoked-refresh',
  background: 'revoked-background',
  'webview-error': 'revoked-error',
  check: 'revoked-manual',
  navigation: 'revoked-navigation'
};

function isPendingRecoveryTarget(target: RecoveryTarget) {
  return target.outcome === 'pending' || target.outcome === 'verification-required';
}

function recoveryTargetId(recovery: LinuxDoVerificationRecovery) {
  return 'kind' in recovery ? 'reading:' + recovery.batchId : hashKey(recovery.queryKey);
}

function retireDocumentInstances(doc: LinuxDoDocumentState) {
  if (doc.page) doc.retiredDocumentInstances.add(doc.page.documentInstance);
  if (doc.probe.phase !== 'empty') doc.retiredDocumentInstances.add(doc.probe.documentInstance);
}

type RecoveryTarget = {
  id: string;
  recovery: LinuxDoVerificationRecovery;
  outcome: 'pending' | ReadResumeOutcome;
  error?: string;
};

export type LinuxDoRecoveryPanel = {
  phase: 'idle' | 'web' | 'checking' | 'result';
  dedicated: boolean;
  openingGeneration?: number;
  routeKey?: string;
  results: { kind: 'page' | 'reading'; outcome: RecoveryTarget['outcome']; error?: string }[];
};

export type LinuxDoVerificationPageEvent = Required<Pick<DiagnosticFields, 'verificationPage' | 'verificationAction'>> &
  Partial<Pick<DiagnosticFields, 'status' | 'hasLoadError' | 'isDocumentUrlMatch' | 'reason'>>;

export type LinuxDoForumDocumentEvent = 'navigation' | 'challenge-return';

type RecoverySession = {
  scope: LinuxDoRecoveryScope;
  phase: Exclude<LinuxDoRecoveryPanel['phase'], 'idle'>;
  routeKey?: string;
  targets: RecoveryTarget[];
  lastCheckTraceId?: string;
};

// A read attached to an existing panel keeps that panel's document and account handoff.
type PanelOpening =
  { purpose: 'login' | 'website'; recovery?: RecoverySession } | { purpose: 'recovery'; recovery: RecoverySession };

type LinuxDoPanel =
  { purpose: 'closed'; openingGeneration?: never; recovery?: never } | (PanelOpening & { openingGeneration: number });

function interruptedRecoveryClose(panel: LinuxDoPanel) {
  return {
    reason: panel.purpose === 'recovery' ? 'authoritative-recovery' : 'initialization-incomplete'
  } as const;
}

type LinuxDoCheckOwner = {
  generation: number;
  webViewSession: number;
} & ({ kind: 'account' } | { kind: 'recovery'; session: RecoverySession; controller: AbortController });

export type LinuxDoRecoveryScope = RecoveryScope;

function markReadingRecovery(
  trace: DiagnosticTrace | null,
  recovery: LinuxDoVerificationRecovery,
  state: DiagnosticFields['readingRecoveryState']
) {
  if (trace && 'kind' in recovery) {
    markDiagnosticStage(trace, 'apply', { source: 'linuxdo', batchId: recovery.batchId, readingRecoveryState: state });
  }
}

export function useVerificationController({
  fetcher,
  getLinuxDoSurfaceGeneration,
  canOpenLinuxDoPanel,
  canRecheckPreviousAccount,
  awaitLinuxDoCookieHandoff,
  awaitLinuxDoWebViewUnmount,
  handoffLinuxDoCookies,
  getRecoveryScope,
  onRecoveryStateChanged,
  changeNodeSeekLoginPanel,
  closeYaohuoLoginPanel,
  commitLinuxDoWebViewUserAgent,
  linuxDoWebViewMountTimerRef,
  linuxDoWebViewRef,
  linuxDoWebViewSessionRef,
  isLinuxDoSurfaceVisible,
  isRecoveryRouteFocused,
  notify,
  onQueuedLinuxDoLoginCanceled,
  onBeforeLinuxDoSurfaceOpened,
  onLoginWebViewFailure,
  onLinuxDoSurfaceClosed,
  onLinuxDoSurfaceOpened,
  prepareLinuxDoCookieResponseBarrier,
  reconcileAccountStatus,
  setLinuxDoWebViewError,
  setLinuxDoWebViewKey,
  setLoadingLinuxDoPage,
  setMountLinuxDoWebView,
  updateLinuxDoSession,
  updateNodeSeekSession
}: {
  fetcher: Fetcher;
  getLinuxDoSurfaceGeneration: () => number | undefined;
  canOpenLinuxDoPanel: () => boolean;
  canRecheckPreviousAccount: () => boolean;
  awaitLinuxDoCookieHandoff: () => Promise<void>;
  awaitLinuxDoWebViewUnmount: () => Promise<void>;
  handoffLinuxDoCookies: (parentTraceId?: string) => Promise<void>;
  getRecoveryScope: () => LinuxDoRecoveryScope;
  onRecoveryStateChanged: (panel: LinuxDoRecoveryPanel) => void;
  changeNodeSeekLoginPanel: (visible: boolean, closeReason?: AuthSurfaceCloseReason) => void;
  closeYaohuoLoginPanel: (reason?: AuthSurfaceCloseReason) => void;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  linuxDoWebViewMountTimerRef: Ref<ReturnType<typeof setTimeout> | null>;
  linuxDoWebViewRef: Ref<WebView | null>;
  linuxDoWebViewSessionRef: Ref<number>;
  isLinuxDoSurfaceVisible: () => boolean;
  isRecoveryRouteFocused: (routeKey: string) => boolean;
  notify: (message: string) => void;
  onQueuedLinuxDoLoginCanceled: () => void;
  onBeforeLinuxDoSurfaceOpened: () => void;
  onLoginWebViewFailure: (site: 'linuxdo', attempt: number, reason: LoginWebViewFailureReason) => void;
  onLinuxDoSurfaceClosed: (options: {
    handoff?: { keepTicket: boolean };
    recheckPrevious?: true;
    reason: AuthSurfaceCloseReason;
    parentTraceId?: string;
  }) => void;
  onLinuxDoSurfaceOpened: (options: { accountBarrier: boolean }) => void;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
  reconcileAccountStatus: (
    source: 'linuxdo',
    options?: { publishAnonymous: boolean }
  ) => Promise<AccountReconcileResult>;
  setLinuxDoWebViewError: Dispatch<SetStateAction<string>>;
  setLinuxDoWebViewKey: Dispatch<SetStateAction<number>>;
  setLoadingLinuxDoPage: Dispatch<SetStateAction<boolean>>;
  setMountLinuxDoWebView: Dispatch<SetStateAction<boolean>>;
  updateLinuxDoSession: (event: SiteSessionEvent) => void;
  updateNodeSeekSession: (event: SiteSessionEvent) => void;
}) {
  const linuxDoVerificationTraceRef = useRef<DiagnosticTrace | null>(null);
  const getLinuxDoSurfaceGenerationRef = useCommittedRef(getLinuxDoSurfaceGeneration);
  const linuxDoVerificationGenerationRef = useRef(0);
  const panel = useRef<LinuxDoPanel>({ purpose: 'closed' });
  const linuxDoEgressSequenceRef = useRef(0);
  const postChallengeWaitTokenRef = useRef(0);
  const linuxDoDocumentRef = useRef<LinuxDoDocumentState>(null);
  initializeRef<LinuxDoDocumentState>(linuxDoDocumentRef, () => ({
    automatic: { phase: 'unarmed' },
    mainSiteEntered: false,
    page: null,
    probe: { phase: 'empty' },
    retiredDocumentInstances: new Set()
  }));
  const linuxDoInitializationConfirmedRef = useRef(false);
  const linuxDoTerminalWebViewSessionRef = useRef<number | null>(null);
  const cancellations = useRef<ReturnType<typeof createRecoveryCancellations>>(null);
  initializeRef(cancellations, createRecoveryCancellations);
  const recoveryRouteFocused = useCallback(() => {
    const routeKey = panel.current.recovery?.routeKey;
    return !routeKey || isRecoveryRouteFocused(routeKey);
  }, [isRecoveryRouteFocused]);
  const linuxDoActiveCheckRef = useRef<LinuxDoCheckOwner | null>(null);
  const [checking, setChecking] = useState(false);
  const checkLinuxDoCookieRef = useRef<() => Promise<void>>(async () => undefined);
  const linuxDoCloseRef = useRef<ReturnType<typeof createLinuxDoCloseHandoff>>(null);
  initializeRef(linuxDoCloseRef, createLinuxDoCloseHandoff);
  const onQueuedLinuxDoLoginCanceledRef = useCommittedRef(onQueuedLinuxDoLoginCanceled);
  const changeLinuxDoPanelRef = useRef<(visible: boolean, websiteOnly?: boolean) => boolean>(() => false);
  const showLinuxDoVerificationRef = useRef<
    ((message?: string, request?: LinuxDoVerificationRequest, routeKey?: string) => Promise<boolean>) | null
  >(null);

  const recordAutoCheckReason = useCallback((reason: AutoCheckReason, webViewKey?: number) => {
    const trace = linuxDoVerificationTraceRef.current;
    if (!trace) return;
    markDiagnosticStage(trace, 'guard', {
      source: 'linuxdo',
      channel: 'webview',
      autoCheckReason: reason,
      ...(webViewKey === undefined ? {} : { webViewKey })
    });
  }, []);

  const revokeAutomatic = useCallback(
    (reason: AutoCheckReason) => {
      const automatic = linuxDoDocumentRef.current.automatic;
      if (automatic.phase !== 'armed' && automatic.phase !== 'waiting') return;
      automatic.phase = 'consumed';
      automatic.waitToken = ++postChallengeWaitTokenRef.current;
      automatic.expectedPathname = undefined;
      recordAutoCheckReason(reason, automatic.webViewKey);
    },
    [recordAutoCheckReason]
  );

  const canContinueAfterChallenge = useCallback(
    (webViewKey: number, nextPathname: string | null) => {
      if (!nextPathname) return false;
      const doc = linuxDoDocumentRef.current;
      const automatic = doc.automatic;
      if (
        (automatic.phase !== 'armed' && automatic.phase !== 'waiting') ||
        automatic.webViewKey !== webViewKey ||
        automatic.generation !== linuxDoVerificationGenerationRef.current ||
        !sameRecoveryScope(automatic.scope, getRecoveryScope())
      )
        return false;
      const page = doc.page;
      if (page) {
        if (page.pathname !== nextPathname) return false;
        return page.hasChallengeMarker === true;
      }
      return Boolean(automatic.expectedPathname && automatic.expectedPathname === nextPathname);
    },
    [getRecoveryScope]
  );

  const continueAfterChallenge = useCallback(
    (nextPathname: string) => {
      const automatic = linuxDoDocumentRef.current.automatic;
      if (automatic.phase !== 'armed' && automatic.phase !== 'waiting') return;
      const alreadyContinuingSamePath =
        linuxDoDocumentRef.current.page === null && automatic.expectedPathname === nextPathname;
      automatic.phase = 'armed';
      automatic.expectedPathname = nextPathname;
      automatic.waitToken = ++postChallengeWaitTokenRef.current;
      if (!alreadyContinuingSamePath) recordAutoCheckReason('continued-after-challenge', automatic.webViewKey);
    },
    [recordAutoCheckReason]
  );

  const cancelLinuxDoEgressProbe = useCallback(
    (
      reason: NonNullable<DiagnosticFields['egressCheckpoint']>,
      forgetDocument = true,
      automaticHandling: 'revoke' | 'preserve' = 'revoke',
      revokeReason?: AutoCheckReason
    ) => {
      const current = linuxDoDocumentRef.current.probe;
      if (automaticHandling === 'revoke') {
        revokeAutomatic(revokeReason ?? CHECKPOINT_REVOCATION_REASONS[reason]);
      }
      const trace = linuxDoVerificationTraceRef.current;
      const snapshot = current.phase === 'empty' ? undefined : current.probe.snapshot();
      const page = linuxDoDocumentRef.current.page;
      if (trace && (reason === 'check' || current.phase === 'active')) {
        markDiagnosticStage(trace, 'guard', {
          source: 'linuxdo',
          surfaceGeneration: getLinuxDoSurfaceGenerationRef.current(),
          egressCheckpoint: reason,
          egressProbeState: snapshot ? (snapshot.completedAt === undefined ? 'pending' : 'completed') : 'not-started',
          ...(snapshot
            ? {
                ...snapshot.fields,
                egressProbeTraceId: snapshot.traceId,
                egressProbeAgeMs: Math.max(0, Date.now() - snapshot.startedAt)
              }
            : {}),
          ...(page
            ? {
                pageStatus: page.pageStatus,
                hasChallengeMarker: page.hasChallengeMarker,
                pageObservationAgeMs: Math.max(0, Date.now() - page.at)
              }
            : {})
        });
      }
      if (current.phase === 'active') current.probe.cancel(reason);
      if (!forgetDocument && current.phase !== 'empty') {
        linuxDoDocumentRef.current.retiredDocumentInstances.add(current.documentInstance);
      }
      linuxDoDocumentRef.current.probe =
        forgetDocument || current.phase === 'empty' ? { phase: 'empty' } : { ...current, phase: 'stopped' };
    },
    [revokeAutomatic]
  );

  const publishRecovery = useCallback(() => {
    const session = panel.current.recovery;
    onRecoveryStateChanged({
      phase: session?.phase || 'idle',
      dedicated: panel.current.purpose === 'website' || panel.current.purpose === 'recovery',
      openingGeneration: panel.current.openingGeneration,
      routeKey: session?.routeKey,
      results:
        session?.targets.map(({ recovery, outcome, error }) => ({
          kind: 'kind' in recovery ? 'reading' : 'page',
          outcome,
          error
        })) || []
    });
  }, [onRecoveryStateChanged]);

  const publishLinuxDoCheck = useCallback(
    (next: LinuxDoCheckOwner | null, reason?: 'unmount' | 'background') => {
      const previous = linuxDoActiveCheckRef.current;
      if (previous === next) return;
      linuxDoActiveCheckRef.current = next;
      if (reason !== 'unmount') {
        setChecking(next !== null);
        // Once the document is gone, ending its check must settle the panel as well.
        // A closed or replaced session owns its own presentation.
        if (
          previous?.kind === 'recovery' &&
          previous.session === panel.current.recovery &&
          previous.session.phase === 'checking'
        ) {
          const { session } = previous;
          panel.current.recovery = {
            ...session,
            phase: 'result',
            targets:
              reason === 'background'
                ? session.targets.map((target) =>
                    target.outcome === 'completed'
                      ? target
                      : { ...target, outcome: 'failed', error: '检测因切到后台而中断；未确认的阅读请求不会重发。' }
                  )
                : session.targets
          };
          publishRecovery();
        }
      }
      if (previous?.kind === 'recovery') previous.controller.abort();
    },
    [publishRecovery]
  );

  const cancelRecoveryTarget = useCallback((target: { recovery: LinuxDoVerificationRecovery }) => {
    if (cancellations.current.targets.has(target.recovery)) return;
    cancellations.current.targets.add(target.recovery);
    if ('kind' in target.recovery) target.recovery.cancel();
    else {
      if (target.recovery.cancel) target.recovery.cancel();
      else void appQueryClient.cancelQueries({ queryKey: target.recovery.queryKey, exact: true });
    }
  }, []);

  const cancelPendingTargets = useCallback(
    (session: RecoverySession | undefined, cancel: (target: RecoveryTarget) => void = cancelRecoveryTarget) => {
      session?.targets.filter((target) => target.outcome !== 'completed').forEach(cancel);
    },
    [cancelRecoveryTarget]
  );

  const clearTimerRef = (ref: Ref<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };

  useEffect(
    () => () => {
      cancelLinuxDoEgressProbe('unmount');
      ++linuxDoVerificationGenerationRef.current;
      publishLinuxDoCheck(null, 'unmount');
      cancelPendingTargets(panel.current.recovery);
      panel.current = { purpose: 'closed' };
      linuxDoCloseRef.current.dispose(cancelRecoveryTarget);
      if (linuxDoVerificationTraceRef.current) {
        finishDiagnosticTrace(linuxDoVerificationTraceRef.current, 'canceled', {
          source: 'linuxdo',
          reason: 'canceled'
        });
        linuxDoVerificationTraceRef.current = null;
      }
      clearTimerRef(linuxDoWebViewMountTimerRef);
    },
    [
      cancelLinuxDoEgressProbe,
      cancelPendingTargets,
      cancelRecoveryTarget,
      publishLinuxDoCheck,
      linuxDoWebViewMountTimerRef
    ]
  );

  const validateRecoveryTargets = useCallback(
    (session: RecoverySession, anonymousOnly = false) => {
      for (const target of session.targets) {
        if (!isPendingRecoveryTarget(target)) continue;
        const recovery = target.recovery;
        const decision = linuxDoReadDecision(
          recovery,
          anonymousOnly,
          sameRecoveryScope(session.scope, getRecoveryScope())
        );
        if (decision !== 'resume') {
          target.outcome = 'stale';
          markReadingRecovery(linuxDoVerificationTraceRef.current, recovery, 'stale');
          target.error =
            'kind' in recovery
              ? '待同步阅读记录已过期或失效，本次未补发。'
              : decision === 'login-required'
                ? '当前为未登录状态，无法继续该账号读取。'
                : '原页面已离开或账号已变化。';
          cancelRecoveryTarget(target);
        }
      }
      return session.targets.some(isPendingRecoveryTarget);
    },
    [cancelRecoveryTarget, getRecoveryScope]
  );

  const finishLinuxDoVerificationTrace = useCallback(
    (trace: DiagnosticTrace, outcome: DiagnosticOutcome, fields: DiagnosticFields = {}) => {
      if (linuxDoVerificationTraceRef.current !== trace) return;
      finishDiagnosticTrace(trace, outcome, { source: 'linuxdo', ...fields });
      linuxDoVerificationTraceRef.current = null;
    },
    []
  );

  const finishActiveTrace = useCallback(
    (outcome: DiagnosticOutcome, fields: DiagnosticFields = {}) => {
      if (linuxDoVerificationTraceRef.current) {
        finishLinuxDoVerificationTrace(linuxDoVerificationTraceRef.current, outcome, fields);
      }
    },
    [finishLinuxDoVerificationTrace]
  );

  const startLinuxDoVerificationTrace = useCallback((mode: 'open' | 'manual') => {
    const previousTrace = linuxDoVerificationTraceRef.current;
    if (previousTrace) {
      finishDiagnosticTrace(previousTrace, 'stale', {
        source: 'linuxdo',
        reason: 'superseded'
      });
    }
    const trace = beginDiagnosticTrace('credential', 'check', {
      source: 'linuxdo',
      mode,
      parentTraceId: panel.current.recovery?.lastCheckTraceId,
      surfaceGeneration: getLinuxDoSurfaceGenerationRef.current()
    });
    linuxDoVerificationTraceRef.current = trace;
    return trace;
  }, []);

  const currentLinuxDoVerificationTrace = useCallback(
    (mode: 'open' | 'manual' = 'manual') => {
      return linuxDoVerificationTraceRef.current || startLinuxDoVerificationTrace(mode);
    },
    [startLinuxDoVerificationTrace]
  );

  const tryLinuxDoPostChallengeCheck = useCallback(() => {
    const automatic = linuxDoDocumentRef.current.automatic;
    const page = linuxDoDocumentRef.current.page;
    const probe = linuxDoDocumentRef.current.probe;
    if (automatic.phase !== 'armed' || !page) return;
    if (!sameRecoveryScope(automatic.scope, getRecoveryScope())) return revokeAutomatic('revoked-scope');
    const isEntryValid = (webViewKey: number, generation: number) =>
      webViewKey === linuxDoWebViewSessionRef.current &&
      generation === linuxDoVerificationGenerationRef.current &&
      isLinuxDoSurfaceVisible() &&
      canOpenLinuxDoPanel() &&
      linuxDoActiveCheckRef.current === null &&
      (!panel.current.recovery || panel.current.recovery.phase === 'web');
    if (!isEntryValid(automatic.webViewKey, automatic.generation)) return revokeAutomatic('skipped-stale-callback');
    if (page.pageStatus === 'unknown' || page.hasChallengeMarker !== false) return;
    if (!recoveryRouteFocused()) return recordAutoCheckReason('skipped-unfocused', automatic.webViewKey);
    if (probe.phase === 'stopped') return recordAutoCheckReason('skipped-probe-stopped', automatic.webViewKey);
    if (probe.phase === 'active' && probe.documentInstance !== page.documentInstance) return;
    const waitToken = ++postChallengeWaitTokenRef.current;
    const expectedProbe = probe.phase === 'active' ? probe.probe : null;
    const expectedDocumentInstance = page.documentInstance;
    const { webViewKey: expectedWebViewKey, generation: expectedGeneration, scope: expectedScope } = automatic;
    automatic.waitToken = waitToken;
    automatic.phase = 'waiting';
    if (expectedProbe) recordAutoCheckReason('waiting-probe', expectedWebViewKey);
    // A diagnostic failure or timeout is still a completion, never a business verdict.
    void (expectedProbe?.settled || Promise.resolve()).then(() => {
      const currentDoc = linuxDoDocumentRef.current;
      const currentProbe = currentDoc.probe;
      const currentPage = currentDoc.page;
      if (currentDoc.automatic !== automatic || automatic.phase !== 'waiting' || automatic.waitToken !== waitToken) {
        return recordAutoCheckReason('skipped-stale-callback', expectedWebViewKey);
      }
      if (!sameRecoveryScope(expectedScope, getRecoveryScope())) return revokeAutomatic('revoked-scope');
      const probeValid =
        expectedProbe === null
          ? currentProbe.phase === 'empty'
          : currentProbe.phase === 'active' &&
            currentProbe.probe === expectedProbe &&
            currentProbe.documentInstance === expectedDocumentInstance;
      if (
        !isEntryValid(expectedWebViewKey, expectedGeneration) ||
        !probeValid ||
        currentPage?.documentInstance !== expectedDocumentInstance
      ) {
        return revokeAutomatic('skipped-stale-callback');
      }
      const focused = recoveryRouteFocused();
      if (!focused || currentPage.pageStatus === 'unknown' || currentPage.hasChallengeMarker !== false) {
        automatic.phase = 'armed';
        automatic.waitToken = ++postChallengeWaitTokenRef.current;
        if (!focused) recordAutoCheckReason('skipped-unfocused', expectedWebViewKey);
        return;
      }
      automatic.phase = 'consumed';
      markDiagnosticStage(currentLinuxDoVerificationTrace('manual'), 'guard', {
        source: 'linuxdo',
        channel: 'webview',
        verificationAction: 'auto-check',
        verificationPage: 'forum',
        autoCheckReason: 'triggered',
        webViewKey: automatic.webViewKey
      });
      void checkLinuxDoCookieRef.current();
    });
  }, [
    canOpenLinuxDoPanel,
    currentLinuxDoVerificationTrace,
    getRecoveryScope,
    isLinuxDoSurfaceVisible,
    linuxDoWebViewSessionRef,
    recordAutoCheckReason,
    recoveryRouteFocused,
    revokeAutomatic
  ]);

  const observeLinuxDoForumDocument = useCallback(
    (webViewKey: number, event: LinuxDoForumDocumentEvent) => {
      if (webViewKey !== linuxDoWebViewSessionRef.current || !isLinuxDoSurfaceVisible() || !canOpenLinuxDoPanel())
        return;
      linuxDoDocumentRef.current.mainSiteEntered = true;
      if (
        event !== 'challenge-return' ||
        (linuxDoDocumentRef.current.automatic.phase !== 'unarmed' &&
          linuxDoDocumentRef.current.automatic.webViewKey === webViewKey) ||
        linuxDoActiveCheckRef.current !== null ||
        (panel.current.recovery && panel.current.recovery.phase !== 'web')
      )
        return;
      linuxDoDocumentRef.current.automatic = {
        webViewKey,
        generation: linuxDoVerificationGenerationRef.current,
        scope: getRecoveryScope(),
        phase: 'armed',
        waitToken: ++postChallengeWaitTokenRef.current
      };
      recordAutoCheckReason('armed', webViewKey);
      tryLinuxDoPostChallengeCheck();
    },
    [
      canOpenLinuxDoPanel,
      getRecoveryScope,
      isLinuxDoSurfaceVisible,
      linuxDoWebViewSessionRef,
      recordAutoCheckReason,
      tryLinuxDoPostChallengeCheck
    ]
  );

  const recordLinuxDoVerificationPageEvent = useCallback(
    (event: LinuxDoVerificationPageEvent, webViewKey: number) => {
      if (!isLinuxDoSurfaceVisible() && !panel.current.recovery) return;
      const isCurrent = webViewKey === linuxDoWebViewSessionRef.current;
      const trace = isCurrent ? currentLinuxDoVerificationTrace('open') : linuxDoVerificationTraceRef.current;
      if (!trace) return;
      markDiagnosticStage(trace, isCurrent ? 'transport' : 'guard', {
        ...event,
        source: 'linuxdo',
        channel: 'webview',
        webViewKey,
        isCurrent,
        surfaceGeneration: getLinuxDoSurfaceGenerationRef.current()
      });
    },
    [currentLinuxDoVerificationTrace, isLinuxDoSurfaceVisible, linuxDoWebViewSessionRef]
  );

  const nextLinuxDoWebViewSession = useCallback(
    (reason: 'check' | 'close' | 'refresh') => {
      cancelLinuxDoEgressProbe(reason);
      linuxDoDocumentRef.current.page = null;
      linuxDoDocumentRef.current.retiredDocumentInstances.clear();
      if (reason !== 'check') {
        linuxDoDocumentRef.current.mainSiteEntered = false;
        linuxDoInitializationConfirmedRef.current = false;
      }
      const nextSession = linuxDoWebViewSessionRef.current + 1;
      linuxDoWebViewSessionRef.current = nextSession;
      setLinuxDoWebViewKey(nextSession);
      return nextSession;
    },
    [cancelLinuxDoEgressProbe, linuxDoWebViewSessionRef, setLinuxDoWebViewKey]
  );

  const unmountLinuxDoWebView = useCallback(() => {
    clearTimerRef(linuxDoWebViewMountTimerRef);
    linuxDoWebViewRef.current?.stopLoading();
    setMountLinuxDoWebView(false);
    setLoadingLinuxDoPage(false);
  }, [linuxDoWebViewMountTimerRef, linuxDoWebViewRef, setMountLinuxDoWebView, setLoadingLinuxDoPage]);

  const retireLinuxDoWebViewForClear = useCallback(() => {
    const documentKey = nextLinuxDoWebViewSession('refresh');
    unmountLinuxDoWebView();
    return documentKey;
  }, [nextLinuxDoWebViewSession, unmountLinuxDoWebView]);

  const setLoadingLinuxDoPageForSession = useCallback(
    (value: boolean, webViewKey?: number) => {
      if (webViewKey !== undefined && webViewKey !== linuxDoWebViewSessionRef.current) {
        return;
      }
      // Android emits loading starts for same-document history updates too.
      setLoadingLinuxDoPage(value);
      const trace = linuxDoVerificationTraceRef.current;
      if (!value && trace) {
        markDiagnosticStage(trace, 'transport', { source: 'linuxdo', channel: 'webview', state: 'ready' });
      }
    },
    [linuxDoWebViewSessionRef, setLoadingLinuxDoPage]
  );

  const beginLinuxDoDocumentNavigation = useCallback(
    (webViewKey: number, nextUrl?: string) => {
      // A network change can retire the document while opening a new panel is blocked in the background.
      if (webViewKey !== linuxDoWebViewSessionRef.current || !isLinuxDoSurfaceVisible()) return;
      const doc = linuxDoDocumentRef.current;
      const hasBoundDocument =
        doc.probe.phase !== 'empty' ||
        doc.page !== null ||
        Boolean(doc.automatic.phase !== 'unarmed' && doc.automatic.expectedPathname);
      const nextPathname = parseTrustedLinuxDoPathname(nextUrl);
      if (!hasBoundDocument) {
        // The expected CDK -> forum navigation precedes binding the returned document.
        cancelLinuxDoEgressProbe('navigation', false, 'preserve');
      } else if (canContinueAfterChallenge(webViewKey, nextPathname)) {
        continueAfterChallenge(nextPathname!);
        cancelLinuxDoEgressProbe('navigation', false, 'preserve');
      } else {
        cancelLinuxDoEgressProbe('navigation', false, 'revoke', 'revoked-navigation');
      }
      retireDocumentInstances(doc);
      doc.page = null;
      linuxDoInitializationConfirmedRef.current = false;
      if (linuxDoActiveCheckRef.current !== null) {
        publishLinuxDoCheck(null);
        finishActiveTrace('canceled', { reason: 'stale' });
      }
    },
    [
      canContinueAfterChallenge,
      cancelLinuxDoEgressProbe,
      continueAfterChallenge,
      finishActiveTrace,
      publishLinuxDoCheck,
      isLinuxDoSurfaceVisible,
      linuxDoWebViewSessionRef
    ]
  );

  const setLinuxDoWebViewErrorForSession = useCallback(
    (value: string, webViewKey?: number, credentialAttempt = 0, recoverableHttpStatus?: 429) => {
      if (webViewKey !== undefined && webViewKey !== linuxDoWebViewSessionRef.current) {
        return;
      }
      if (recoverableHttpStatus === 429) {
        // A rate-limit response is not proof of a challenge or a terminal
        // document failure. Await the normal document and identity checks.
        setLinuxDoWebViewError(value);
        return;
      }
      if (value) cancelLinuxDoEgressProbe('webview-error', false);
      setLinuxDoWebViewError(value);
      const session = webViewKey ?? linuxDoWebViewSessionRef.current;
      if (value && linuxDoTerminalWebViewSessionRef.current === session) {
        return;
      }
      const trace =
        linuxDoVerificationTraceRef.current ||
        (value && isLinuxDoSurfaceVisible() ? currentLinuxDoVerificationTrace('open') : null);
      if (value) {
        linuxDoTerminalWebViewSessionRef.current = session;
        const reason: LoginWebViewFailureReason = value.includes('已停止')
          ? 'renderer_gone'
          : value.includes('超时')
            ? 'timeout'
            : 'network_error';
        if (trace) {
          markDiagnosticStage(trace, 'transport', { source: 'linuxdo', channel: 'webview', state: 'failure', reason });
          finishLinuxDoVerificationTrace(trace, 'failure', { reason });
        }
        onLoginWebViewFailure('linuxdo', credentialAttempt, reason);
      }
    },
    [
      cancelLinuxDoEgressProbe,
      currentLinuxDoVerificationTrace,
      finishLinuxDoVerificationTrace,
      linuxDoWebViewSessionRef,
      isLinuxDoSurfaceVisible,
      onLoginWebViewFailure,
      setLinuxDoWebViewError
    ]
  );

  const resetLinuxDoWebView = useCallback(() => {
    const session = panel.current.recovery;
    if (!canOpenLinuxDoPanel() || linuxDoCloseRef.current.isClosing() || (session && session.phase !== 'web')) return;
    publishLinuxDoCheck(null);
    if (session && !validateRecoveryTargets(session)) {
      session.phase = 'result';
      nextLinuxDoWebViewSession('refresh');
      linuxDoWebViewRef.current?.stopLoading();
      setMountLinuxDoWebView(false);
      setLoadingLinuxDoPageForSession(false);
      void awaitLinuxDoWebViewUnmount().then(() => {
        if (panel.current.recovery === session && isLinuxDoSurfaceVisible())
          onLinuxDoSurfaceClosed(interruptedRecoveryClose(panel.current));
      });
      publishRecovery();
      return;
    }
    const trace =
      linuxDoVerificationTraceRef.current ||
      (isLinuxDoSurfaceVisible() ? currentLinuxDoVerificationTrace('open') : null);
    if (trace) {
      markDiagnosticStage(trace, 'transport', {
        source: 'linuxdo',
        channel: 'webview',
        state: 'reset'
      });
    }
    const nextSession = nextLinuxDoWebViewSession('refresh');
    clearTimerRef(linuxDoWebViewMountTimerRef);
    linuxDoWebViewRef.current?.stopLoading();
    setMountLinuxDoWebView(false);
    setLoadingLinuxDoPageForSession(true, nextSession);
    setLinuxDoWebViewErrorForSession('', nextSession);
    const mount = () => {
      if (linuxDoWebViewSessionRef.current !== nextSession || !isLinuxDoSurfaceVisible()) return;
      linuxDoWebViewMountTimerRef.current = setTimeout(() => {
        linuxDoWebViewMountTimerRef.current = null;
        if (linuxDoWebViewSessionRef.current !== nextSession || !isLinuxDoSurfaceVisible()) return;
        setMountLinuxDoWebView(true);
      }, 80);
    };
    void prepareLinuxDoCookieResponseBarrier().then(mount, () => {
      setLoadingLinuxDoPageForSession(false, nextSession);
      setLinuxDoWebViewErrorForSession('登录会话交接未完成，请点击刷新页面重试。', nextSession);
    });
  }, [
    awaitLinuxDoWebViewUnmount,
    canOpenLinuxDoPanel,
    onLinuxDoSurfaceClosed,
    publishRecovery,
    validateRecoveryTargets,
    currentLinuxDoVerificationTrace,
    publishLinuxDoCheck,
    linuxDoWebViewMountTimerRef,
    linuxDoWebViewRef,
    linuxDoWebViewSessionRef,
    isLinuxDoSurfaceVisible,
    nextLinuxDoWebViewSession,
    prepareLinuxDoCookieResponseBarrier,
    setLinuxDoWebViewErrorForSession,
    setLoadingLinuxDoPageForSession,
    setMountLinuxDoWebView
  ]);

  const closeLinuxDoPanel = useCallback(
    (
      cancelCurrentRecovery = true,
      reason: AuthSurfaceCloseReason = 'close-button',
      handoff?: { keepTicket: boolean }
    ) => {
      const session = panel.current.recovery;
      if (!isLinuxDoSurfaceVisible() && !session && !linuxDoCloseRef.current.isClosing()) return;
      const userDismissed = reason === 'close-button' || reason === 'hardware-back';
      const cancelOnClose = (target: { recovery: LinuxDoVerificationRecovery }) => {
        const { recovery } = target;
        if (userDismissed && !('kind' in recovery)) {
          if (recovery.dismissalGroup) cancellations.current.dismissedGroups.add(recovery.dismissalGroup);
          const query = getQueryEntry(appQueryClient, recovery.queryKey);
          if (query) cancellations.current.dismissedQueries.set(query, queryUpdateStamp(query));
        }
        cancelRecoveryTarget(target);
      };
      const page = linuxDoDocumentRef.current.page;
      // The page permits cookie handoff; Account still confirms identity after unmount.
      const initializedDocument =
        page?.pageStatus === 'logged-in' && page.hasSessionInitialization === true && page.hasChallengeMarker === false;
      const websiteOnly = panel.current.purpose === 'website';
      const needsInitialization =
        (!websiteOnly || linuxDoDocumentRef.current.mainSiteEntered) &&
        !linuxDoInitializationConfirmedRef.current &&
        !initializedDocument;
      const recheckPrevious = needsInitialization && websiteOnly && userDismissed && canRecheckPreviousAccount();
      if (
        needsInitialization &&
        !recheckPrevious &&
        reason !== 'authoritative-recovery' &&
        reason !== 'source-disabled'
      )
        reason = 'initialization-incomplete';
      cancelLinuxDoEgressProbe('close');
      if (session && cancelCurrentRecovery) {
        cancelPendingTargets(session, cancelOnClose);
        if (session.targets.some((target) => 'kind' in target.recovery && target.outcome !== 'completed'))
          notify('本次阅读同步已停止，未确认的请求不会重发。');
      }
      panel.current = { purpose: 'closed' };
      if (!linuxDoCloseRef.current.isClosing()) {
        publishRecovery();
        linuxDoVerificationGenerationRef.current += 1;
        publishLinuxDoCheck(null);
      }
      if (cancelCurrentRecovery && linuxDoCloseRef.current.cancel(cancelOnClose, reason) && !handoff) {
        onQueuedLinuxDoLoginCanceledRef.current();
      }
      const trace = linuxDoVerificationTraceRef.current;
      if (trace) {
        markDiagnosticStage(trace, 'apply', {
          source: 'linuxdo',
          state: 'linuxdo-panel-closed'
        });
        if (reason !== 'authoritative-recovery') {
          finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled', closeReason: reason });
        }
      }
      if (linuxDoCloseRef.current.isClosing()) {
        try {
          linuxDoWebViewRef.current?.stopLoading();
        } finally {
          setMountLinuxDoWebView(false);
          setLoadingLinuxDoPage(false);
          setLinuxDoWebViewError('');
        }
        return;
      }
      const wasVisible = isLinuxDoSurfaceVisible();
      const nextSession = nextLinuxDoWebViewSession('close');
      const completeClose = linuxDoCloseRef.current.begin();
      clearTimerRef(linuxDoWebViewMountTimerRef);
      try {
        linuxDoWebViewRef.current?.stopLoading();
      } finally {
        setMountLinuxDoWebView(false);
        setLoadingLinuxDoPageForSession(false, nextSession);
        setLinuxDoWebViewErrorForSession('', nextSession);
        if (wasVisible)
          onLinuxDoSurfaceClosed({
            reason,
            ...(handoff && { handoff }),
            ...(recheckPrevious && { recheckPrevious: true })
          });
        completeClose(wasVisible && !session?.routeKey, {
          visible: isLinuxDoSurfaceVisible,
          openLogin: (websiteOnly) => changeLinuxDoPanelRef.current(true, websiteOnly),
          loginCanceled: () => onQueuedLinuxDoLoginCanceledRef.current(),
          isCurrent: (recovery) => !cancellations.current.targets.has(recovery) && recovery.isCurrent(),
          verification: () => showLinuxDoVerificationRef.current
        });
      }
    },
    [
      cancelLinuxDoEgressProbe,
      cancelPendingTargets,
      cancelRecoveryTarget,
      canRecheckPreviousAccount,
      publishRecovery,
      finishLinuxDoVerificationTrace,
      publishLinuxDoCheck,
      isLinuxDoSurfaceVisible,
      linuxDoWebViewMountTimerRef,
      linuxDoWebViewRef,
      nextLinuxDoWebViewSession,
      onLinuxDoSurfaceClosed,
      notify,
      setLinuxDoWebViewError,
      setLinuxDoWebViewErrorForSession,
      setLoadingLinuxDoPage,
      setLoadingLinuxDoPageForSession,
      setMountLinuxDoWebView
    ]
  );
  useEffect(() => {
    const session = panel.current.recovery;
    if (!session) return;
    const scope = getRecoveryScope();
    // The source lifecycle releases the entire group together when disabled.
    if (scope.sourceEnabled && !sameRecoveryScope(session.scope, scope)) closeLinuxDoPanel(true, 'navigation-away');
  });

  const showNodeSeekVerification = useCallback(
    (message = 'NodeSeek 需要完成 Cloudflare 验证') => {
      closeLinuxDoPanel(true, 'switch-surface');
      changeNodeSeekLoginPanel(true);
      closeYaohuoLoginPanel('switch-surface');
      updateNodeSeekSession({ type: 'verification-required', message });
      notify(message);
      return true;
    },
    [changeNodeSeekLoginPanel, closeLinuxDoPanel, closeYaohuoLoginPanel, notify, updateNodeSeekSession]
  );

  const openLinuxDoPanel = useCallback(
    (next: PanelOpening) => {
      const trace = currentLinuxDoVerificationTrace('open');
      if (!canOpenLinuxDoPanel()) {
        markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'disabled' });
        finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'source_disabled' });
        return false;
      }
      if (
        next.purpose !== 'recovery' &&
        linuxDoCloseRef.current.queueLogin(next.purpose === 'website', cancelRecoveryTarget)
      ) {
        markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'queued' });
        return true;
      }
      onBeforeLinuxDoSurfaceOpened();
      markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'open' });
      const accountBarrier = next.purpose !== 'recovery';
      const takingOverDedicatedRecovery = accountBarrier && panel.current.purpose === 'recovery';
      cancelPendingTargets(panel.current.recovery);
      panel.current = { ...next, openingGeneration: ++linuxDoVerificationGenerationRef.current };
      publishLinuxDoCheck(null);
      publishRecovery();
      if (!isLinuxDoSurfaceVisible() || takingOverDedicatedRecovery) onLinuxDoSurfaceOpened({ accountBarrier });
      resetLinuxDoWebView();
      return true;
    },
    [
      cancelPendingTargets,
      cancelRecoveryTarget,
      publishRecovery,
      canOpenLinuxDoPanel,
      currentLinuxDoVerificationTrace,
      finishLinuxDoVerificationTrace,
      publishLinuxDoCheck,
      isLinuxDoSurfaceVisible,
      onBeforeLinuxDoSurfaceOpened,
      onLinuxDoSurfaceOpened,
      resetLinuxDoWebView
    ]
  );
  const changeLinuxDoPanel = useCallback(
    (visible: boolean, websiteOnly = false) => {
      if (visible) return openLinuxDoPanel({ purpose: websiteOnly ? 'website' : 'login' });
      closeLinuxDoPanel();
      return true;
    },
    [closeLinuxDoPanel, openLinuxDoPanel]
  );
  useCommitRefValue(changeLinuxDoPanelRef, changeLinuxDoPanel);

  const showLinuxDoVerification = useCallback(
    async (message = 'linux.do 需要完成 Cloudflare 验证', request?: LinuxDoVerificationRequest, routeKey?: string) => {
      const website = request && !('resume' in request) ? request : undefined;
      const recovery = request && 'resume' in request ? request : undefined;
      if (website && !website.isCurrent()) return false;
      if (!canOpenLinuxDoPanel()) {
        if (website || (recovery && 'explicit' in recovery && recovery.explicit && recovery.isCurrent()))
          notify('暂时无法打开网站验证，请稍后重试。');
        if (recovery?.cancel && !panel.current.recovery?.targets.some((target) => target.recovery === recovery))
          cancelRecoveryTarget({ recovery });
        return false;
      }
      const previous = panel.current.recovery;
      if (
        !recovery &&
        (previous || isLinuxDoSurfaceVisible()) &&
        (!previous?.routeKey || (website && previous.routeKey === routeKey))
      )
        return true;
      if (recovery) {
        if (cancellations.current.targets.has(recovery) || !recovery.isCurrent()) return false;
        if ('kind' in recovery && recovery.isExpired?.()) {
          recovery.cancel();
          cancellations.current.targets.add(recovery);
          notify('待同步阅读记录已过期或失效，本次未补发。');
          return false;
        }
        const id = recoveryTargetId(recovery);
        if (!('kind' in recovery) && recovery.dismissalGroup) {
          if (recovery.explicit) cancellations.current.dismissedGroups.delete(recovery.dismissalGroup);
          else if (cancellations.current.dismissedGroups.has(recovery.dismissalGroup)) return false;
        }
        if (!('kind' in recovery) && !recovery.explicit) {
          const query = getQueryEntry(appQueryClient, recovery.queryKey);
          if (query && cancellations.current.dismissedQueries.get(query) === queryUpdateStamp(query)) return false;
          if (query) cancellations.current.dismissedQueries.delete(query);
        }
        const session = panel.current.recovery;
        if (session && (!session.routeKey || session.routeKey === routeKey)) {
          const index = session.targets.findIndex((target) => target.id === id);
          if (index < 0) {
            session.targets.push({ id, recovery, outcome: 'pending' });
            markReadingRecovery(currentLinuxDoVerificationTrace('open'), recovery, 'paused');
            publishRecovery();
          } else if (!('kind' in recovery) && !session.targets[index].recovery.isCurrent()) {
            cancelRecoveryTarget(session.targets[index]);
            // Replace the target object so a late check cannot overwrite this attempt.
            session.targets[index] = { id, recovery, outcome: 'pending' };
            publishRecovery();
          }
          return true;
        }
      }
      if (previous?.routeKey && previous.routeKey !== routeKey) closeLinuxDoPanel(true, 'navigation-away');
      const queued = linuxDoCloseRef.current.queueVerification(
        message,
        request,
        routeKey,
        cancelRecoveryTarget,
        onQueuedLinuxDoLoginCanceledRef.current
      );
      if (queued) return queued;
      let next: PanelOpening = { purpose: website ? 'website' : 'login' };
      if (recovery) {
        const existing = panel.current.purpose !== 'closed' && isLinuxDoSurfaceVisible() ? panel.current : null;
        const session: RecoverySession = {
          scope: getRecoveryScope(),
          phase: 'web',
          routeKey: existing ? undefined : routeKey,
          targets: [{ id: recoveryTargetId(recovery), recovery, outcome: 'pending' }]
        };
        markReadingRecovery(startLinuxDoVerificationTrace('open'), recovery, 'paused');
        if (existing) {
          panel.current = { ...existing, recovery: session };
          // Invalidate a pending account check without replacing the open WebView.
          ++linuxDoVerificationGenerationRef.current;
          publishLinuxDoCheck(null);
          publishRecovery();
          return true;
        }
        next = { purpose: 'recovery', recovery: session };
      }
      changeNodeSeekLoginPanel(false, 'switch-surface');
      closeYaohuoLoginPanel('switch-surface');
      if (!openLinuxDoPanel(next)) return false;
      if (!request) {
        updateLinuxDoSession({ type: 'verification-started', at: new Date().toISOString() });
      }
      notify(message);
      return true;
    },
    [
      openLinuxDoPanel,
      closeLinuxDoPanel,
      cancelRecoveryTarget,
      getRecoveryScope,
      publishRecovery,
      canOpenLinuxDoPanel,
      isLinuxDoSurfaceVisible,
      currentLinuxDoVerificationTrace,
      changeNodeSeekLoginPanel,
      closeYaohuoLoginPanel,
      finishLinuxDoVerificationTrace,
      publishLinuxDoCheck,
      notify,
      startLinuxDoVerificationTrace,
      updateLinuxDoSession
    ]
  );
  useCommitRefValue(showLinuxDoVerificationRef, showLinuxDoVerification);

  const handleLinuxDoMessage = useCallback(
    (event: WebViewMessageEvent, webViewKey?: number) => {
      if (webViewKey !== undefined && webViewKey !== linuxDoWebViewSessionRef.current) {
        const trace = linuxDoVerificationTraceRef.current;
        if (trace) {
          markDiagnosticStage(trace, 'guard', {
            source: 'linuxdo',
            isCurrent: false,
            reason: 'stale'
          });
        }
        return;
      }
      if (!isLinuxDoSurfaceVisible()) {
        return;
      }
      if (!shouldOpenLoginWebViewUrl(event.nativeEvent.url, ['linux.do'])) {
        return;
      }
      try {
        const data = JSON.parse(event.nativeEvent.data) as Record<string, unknown>;
        const isEgressDocument =
          canOpenLinuxDoPanel() &&
          webViewKey !== undefined &&
          /^https:\/\/linux\.do(?:\/|$)/.test(event.nativeEvent.url);
        const currentDocState = linuxDoDocumentRef.current;
        const currentProbeState = currentDocState.probe;
        if (data.type === 'linuxdo-egress-probe') {
          if (
            isEgressDocument &&
            currentProbeState.phase === 'active' &&
            data.documentKey === currentProbeState.documentKey
          )
            currentProbeState.probe.receive(data);
          return;
        }
        const message = parseLinuxDoWebViewMessage(data, event.nativeEvent.url);
        const parsedDocument = isEgressDocument ? message?.document : null;
        if (message) {
          if (
            currentProbeState.phase === 'stopped' &&
            (data.documentKey === currentProbeState.documentKey ||
              parsedDocument?.documentInstance === currentProbeState.documentInstance)
          )
            return;
          if (
            parsedDocument &&
            (currentDocState.retiredDocumentInstances.has(parsedDocument.documentInstance) ||
              parsedDocument.documentClock < (currentDocState.page?.documentClock ?? 0) ||
              (currentProbeState.phase !== 'empty' && parsedDocument.documentClock < currentProbeState.documentClock))
          )
            return;
        }
        const userAgent = message?.userAgent;
        const trace = linuxDoVerificationTraceRef.current;
        if (trace) {
          markDiagnosticStage(trace, 'parse', {
            source: 'linuxdo',
            messageRecognized: Boolean(message),
            ...(message
              ? {
                  pageStatus: message.state.pageStatus,
                  hasChallengeMarker: message.state.hasChallengeMarker,
                  hasSessionInitialization: message.state.hasSessionInitialization
                }
              : {}),
            userAgentSource: userAgent === undefined ? 'unknown' : 'webview',
            ...(userAgent === undefined ? {} : { userAgentHash: diagnosticUserAgentHash(userAgent) })
          });
        }
        if (message && userAgent !== undefined) {
          if (userAgent) {
            commitLinuxDoWebViewUserAgent(userAgent);
          }
          const webView = linuxDoWebViewRef.current;
          if (webView && !parsedDocument && trace) {
            markDiagnosticStage(trace, 'guard', { source: 'linuxdo', channel: 'webview', reason: 'invalid_response' });
          }
          if (parsedDocument && webViewKey !== undefined) {
            const currentDoc = linuxDoDocumentRef.current;
            const priorPage = currentDoc.page;
            const currentProbe = currentDoc.probe;
            const sameObservedDocument =
              priorPage !== null && priorPage.documentInstance === parsedDocument.documentInstance;
            const sameActiveProbe =
              currentProbe.phase === 'active' && currentProbe.documentInstance === parsedDocument.documentInstance;
            const isDocumentChange =
              (priorPage !== null && !sameObservedDocument) || (currentProbe.phase === 'active' && !sameActiveProbe);
            if (isDocumentChange) {
              retireDocumentInstances(currentDoc);
              if (canContinueAfterChallenge(webViewKey, parsedDocument.pathname)) {
                continueAfterChallenge(parsedDocument.pathname);
                if (currentDoc.automatic.phase !== 'unarmed') currentDoc.automatic.expectedPathname = undefined;
                if (currentProbe.phase === 'active') cancelLinuxDoEgressProbe('navigation', true, 'preserve');
              } else if (currentProbe.phase === 'active') {
                cancelLinuxDoEgressProbe('navigation', true, 'revoke', 'revoked-document-change');
              } else {
                revokeAutomatic('revoked-document-change');
              }
            } else if (currentDoc.automatic.phase !== 'unarmed' && currentDoc.automatic.expectedPathname) {
              if (parsedDocument.pathname === currentDoc.automatic.expectedPathname) {
                currentDoc.automatic.expectedPathname = undefined;
              } else {
                revokeAutomatic('revoked-document-change');
              }
            }
            if (webView && !sameActiveProbe) {
              const parentTrace = currentLinuxDoVerificationTrace('open');
              linuxDoDocumentRef.current.probe = {
                phase: 'active',
                documentKey: parsedDocument.documentKey,
                documentInstance: parsedDocument.documentInstance,
                documentClock: parsedDocument.documentClock,
                probe: startCloudflareEgressProbe({
                  fetcher,
                  userAgent,
                  documentKey: parsedDocument.documentKey,
                  parentTraceId: parentTrace.traceId,
                  probeId: `${parentTrace.traceId}-egress-${++linuxDoEgressSequenceRef.current}`,
                  injectJavaScript: (script) => webView.injectJavaScript(script)
                })
              };
            }
            linuxDoDocumentRef.current.mainSiteEntered = true;
            linuxDoDocumentRef.current.page = {
              ...parsedDocument,
              ...message.state,
              at: Date.now()
            };
            tryLinuxDoPostChallengeCheck();
          }
        }
      } catch {
        const trace = linuxDoVerificationTraceRef.current;
        if (trace) {
          markDiagnosticStage(trace, 'parse', {
            source: 'linuxdo',
            messageRecognized: false,
            reason: 'invalid_response'
          });
        }
        // Ignore unrelated messages from the page.
      }
    },
    [
      canContinueAfterChallenge,
      canOpenLinuxDoPanel,
      cancelLinuxDoEgressProbe,
      commitLinuxDoWebViewUserAgent,
      continueAfterChallenge,
      currentLinuxDoVerificationTrace,
      fetcher,
      linuxDoWebViewRef,
      linuxDoWebViewSessionRef,
      isLinuxDoSurfaceVisible,
      revokeAutomatic,
      tryLinuxDoPostChallengeCheck
    ]
  );

  const retryLinuxDoRecovery = useCallback(() => {
    const session = panel.current.recovery;
    if (!session || session.phase !== 'result' || !canOpenLinuxDoPanel()) return;
    if (validateRecoveryTargets(session)) {
      session.phase = 'web';
      onBeforeLinuxDoSurfaceOpened();
      onLinuxDoSurfaceOpened({ accountBarrier: panel.current.purpose !== 'recovery' });
      resetLinuxDoWebView();
    }
    publishRecovery();
  }, [
    canOpenLinuxDoPanel,
    onBeforeLinuxDoSurfaceOpened,
    onLinuxDoSurfaceOpened,
    publishRecovery,
    resetLinuxDoWebView,
    validateRecoveryTargets
  ]);

  const ownsLinuxDoCheck = useCallback(
    (check: LinuxDoCheckOwner) =>
      linuxDoActiveCheckRef.current === check &&
      linuxDoWebViewSessionRef.current === check.webViewSession &&
      linuxDoVerificationGenerationRef.current === check.generation &&
      (check.kind === 'account' || panel.current.recovery === check.session),
    [linuxDoWebViewSessionRef]
  );

  const unmountDocumentForCheck = useCallback(
    async (check: LinuxDoCheckOwner, current: () => boolean, websiteOnly = false) => {
      const needsInitialization = !websiteOnly || linuxDoDocumentRef.current.mainSiteEntered;
      if (
        needsInitialization &&
        !(await waitForLinuxDoLoginInitialization(() => linuxDoDocumentRef.current.page, current))
      )
        return false;
      if (!current()) return false;
      if (needsInitialization) linuxDoInitializationConfirmedRef.current = true;
      if (check.kind === 'recovery') {
        check.session.phase = 'checking';
        publishRecovery();
      }
      check.webViewSession = nextLinuxDoWebViewSession('check');
      unmountLinuxDoWebView();
      if (check.kind === 'recovery') validateRecoveryTargets(check.session);
      await awaitLinuxDoWebViewUnmount();
      return true;
    },
    [
      awaitLinuxDoWebViewUnmount,
      nextLinuxDoWebViewSession,
      publishRecovery,
      unmountLinuxDoWebView,
      validateRecoveryTargets
    ]
  );

  const checkRecovery = useCallback(
    async (check: Extract<LinuxDoCheckOwner, { kind: 'recovery' }>, trace: DiagnosticTrace) => {
      const { session } = check;
      const current = () =>
        ownsLinuxDoCheck(check) &&
        (session.phase === 'web' || session.phase === 'checking') &&
        sameRecoveryScope(session.scope, getRecoveryScope()) &&
        (session.phase === 'checking' || isLinuxDoSurfaceVisible()) &&
        canOpenLinuxDoPanel();
      session.lastCheckTraceId = trace.traceId;
      try {
        if (!(await unmountDocumentForCheck(check, current)) || !current()) return;
        let anonymousOnly = false;
        if (panel.current.purpose !== 'recovery') {
          await handoffLinuxDoCookies(trace.traceId);
          if (!current()) return;
          const result = await reconcileAccountStatus('linuxdo', { publishAnonymous: true });
          if (!ownsLinuxDoCheck(check)) return;
          if (result.status === 'stale' || result.status === 'unknown') {
            if (result.status === 'unknown' && result.errorInfo?.reason !== 'account_handoff_storage')
              throw new Error(result.error);
            validateRecoveryTargets(session);
            for (const target of session.targets) {
              if (!isPendingRecoveryTarget(target)) continue;
              target.outcome = 'verification-required';
              target.error = result.status === 'stale' ? '账号核对已中断，请重新验证。' : result.error;
            }
            if (result.status === 'stale') finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled' });
            else finishLinuxDoVerificationTrace(trace, 'failure', { reason: 'storage_error' });
            return;
          }
          const sameScope = sameRecoveryScope(session.scope, getRecoveryScope());
          const { scope } = session;
          const stablyAnonymous =
            result.status === 'anonymous' &&
            scope.identityKey === 'linuxdo:anonymous' &&
            scope.identityTrust === 'none' &&
            scope.sourceEnabled === true;
          if (
            result.status === 'changed' ||
            !sameScope ||
            scope.identityTrust === 'unknown' ||
            (result.status === 'anonymous' && !stablyAnonymous)
          ) {
            closeLinuxDoPanel(true, 'authoritative-recovery');
            finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
            return;
          }
          if (!current()) return;
          anonymousOnly = stablyAnonymous;
        }
        onLinuxDoSurfaceClosed({
          reason: 'authoritative-recovery',
          parentTraceId: trace.traceId
        });
        await awaitLinuxDoCookieHandoff();
        if (!current()) return;
        markDiagnosticStage(trace, 'apply', { source: 'linuxdo', state: 'resuming-read' });
        // Snapshot this check's targets; notifications arriving later wait for another explicit check.
        for (const target of [...session.targets]) {
          if (!current()) return;
          validateRecoveryTargets(session, anonymousOnly);
          if (!isPendingRecoveryTarget(target)) continue;
          markReadingRecovery(trace, target.recovery, 'resuming');
          try {
            const recovery = target.recovery;
            const outcome = await resumeVerifiedRead({ site: 'linuxdo', read: recovery }, check.controller.signal);
            if (!current()) return;
            target.outcome = outcome;
            if (outcome === 'failed') {
              if ('kind' in target.recovery) target.error = target.recovery.failureMessage;
              else {
                const error = getQueryEntry(appQueryClient, target.recovery.queryKey)?.state.error;
                if (error) target.error = errorMessage(error);
              }
            }
          } catch (error) {
            if (!current()) return;
            target.outcome = 'failed';
            target.error = errorMessage(error);
          }
          markReadingRecovery(
            trace,
            target.recovery,
            target.outcome === 'verification-required' ? 'blocked' : target.outcome
          );
          publishRecovery();
        }
        if (!current()) return;
        if (session.targets.every((target) => target.outcome === 'completed')) {
          const hasPage = session.targets.some((target) => !('kind' in target.recovery));
          const hasReading = session.targets.some((target) => 'kind' in target.recovery);
          closeLinuxDoPanel(false, 'authoritative-recovery');
          notify(
            hasPage && hasReading
              ? 'linux.do 页面已恢复，阅读记录已同步。'
              : hasReading
                ? 'linux.do 阅读记录已同步。'
                : 'linux.do 验证已通过，页面已恢复。'
          );
          finishLinuxDoVerificationTrace(trace, 'success');
        } else {
          const blocked = session.targets.some((target) => target.outcome === 'verification-required');
          finishLinuxDoVerificationTrace(trace, blocked ? 'blocked' : 'failure', {
            reason: blocked ? 'verification_required' : 'refresh_failed'
          });
        }
      } catch (error) {
        if (!current()) return;
        if (session.phase === 'web') {
          setLinuxDoWebViewError(errorMessage(error));
          finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'identity_pending' });
          return;
        }
        for (const target of session.targets) {
          if (!isPendingRecoveryTarget(target)) continue;
          target.outcome = 'failed';
          markReadingRecovery(trace, target.recovery, 'failed');
          target.error = `会话交接失败：${errorMessage(error)}`;
          cancelRecoveryTarget(target);
        }
        finishLinuxDoVerificationTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
      }
    },
    [
      awaitLinuxDoCookieHandoff,
      canOpenLinuxDoPanel,
      cancelRecoveryTarget,
      closeLinuxDoPanel,
      finishLinuxDoVerificationTrace,
      getRecoveryScope,
      handoffLinuxDoCookies,
      isLinuxDoSurfaceVisible,
      notify,
      onLinuxDoSurfaceClosed,
      ownsLinuxDoCheck,
      publishRecovery,
      reconcileAccountStatus,
      setLinuxDoWebViewError,
      unmountDocumentForCheck,
      validateRecoveryTargets
    ]
  );

  const checkLinuxDoCookie = useCallback(async () => {
    revokeAutomatic('revoked-manual');
    const session = panel.current.recovery;
    if (linuxDoActiveCheckRef.current || !canOpenLinuxDoPanel()) return;
    if (session ? session.phase !== 'web' || !recoveryRouteFocused() : !isLinuxDoSurfaceVisible()) return;
    const scope = {
      generation: linuxDoVerificationGenerationRef.current,
      webViewSession: linuxDoWebViewSessionRef.current
    };
    const check: LinuxDoCheckOwner = session
      ? { ...scope, kind: 'recovery', session, controller: new AbortController() }
      : { ...scope, kind: 'account' };
    publishLinuxDoCheck(check);
    const trace = currentLinuxDoVerificationTrace('manual');
    setLinuxDoWebViewError('');
    const isCurrentLinuxDoCheck = () =>
      ownsLinuxDoCheck(check) &&
      canOpenLinuxDoPanel() &&
      isLinuxDoSurfaceVisible() &&
      !linuxDoCloseRef.current.isClosing();
    try {
      if (check.kind === 'recovery') {
        await checkRecovery(check, trace);
        return;
      }
      markDiagnosticStage(trace, 'credential', { source: 'linuxdo', state: 'started' });
      const websiteOnly = panel.current.purpose === 'website';
      if (!(await unmountDocumentForCheck(check, isCurrentLinuxDoCheck, websiteOnly)) || !isCurrentLinuxDoCheck())
        return;
      await handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      const result = websiteOnly
        ? await reconcileAccountStatus('linuxdo', { publishAnonymous: true })
        : await reconcileAccountStatus('linuxdo');
      if (!isCurrentLinuxDoCheck() || result.status === 'stale') {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
        return;
      }
      // Committing a changed identity can advance the native epoch. Join that handoff
      // before releasing the Account business barrier, even though the page is already gone.
      await handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      const blockCheck = (message: string, reason: 'identity_pending' | 'login_required') => {
        setLinuxDoWebViewError(message);
        notify(message);
        finishLinuxDoVerificationTrace(trace, 'blocked', { reason });
      };
      if (result.status === 'unknown') {
        blockCheck(
          `${websiteOnly ? 'linux.do 主站访问暂时无法确认' : 'linux.do 登录状态暂时无法确认'}：${result.error}`,
          'identity_pending'
        );
        return;
      }
      const loginConfirmed = result.session.status === 'logged-in' && Boolean(result.session.currentUser?.id);
      markDiagnosticStage(trace, 'credential', {
        source: 'linuxdo',
        hasCredential: loginConfirmed,
        isLoggedIn: loginConfirmed
      });
      if (!loginConfirmed) {
        if (
          websiteOnly &&
          !result.partial &&
          (result.session.status === 'verified' || result.session.status === 'anonymous')
        ) {
          closeLinuxDoPanel(false, 'authoritative-recovery');
          notify('linux.do 主站可访问，当前未登录。');
          finishLinuxDoVerificationTrace(trace, 'success', { isLoggedIn: false });
          return;
        }
        blockCheck('linux.do 当前为未登录状态，请刷新页面登录后再检测。', 'login_required');
        return;
      }
      setLinuxDoWebViewError('');
      closeLinuxDoPanel(false, 'authoritative-recovery');
      notify('linux.do 登录身份已确认。');
      finishLinuxDoVerificationTrace(trace, 'success', {
        hasCredential: true,
        isLoggedIn: true
      });
    } catch (error) {
      if (isCurrentLinuxDoCheck()) {
        setLinuxDoWebViewError(`登录会话交接或检测失败：${errorMessage(error)}，请重试检测或刷新页面。`);
        notify(errorMessage(error));
        finishLinuxDoVerificationTrace(trace, 'failure', {
          reason: normalizeDiagnosticReason(error)
        });
      } else {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
      }
    } finally {
      if (linuxDoActiveCheckRef.current === check) publishLinuxDoCheck(null);
    }
  }, [
    canOpenLinuxDoPanel,
    checkRecovery,
    handoffLinuxDoCookies,
    closeLinuxDoPanel,
    currentLinuxDoVerificationTrace,
    finishLinuxDoVerificationTrace,
    isLinuxDoSurfaceVisible,
    linuxDoWebViewSessionRef,
    notify,
    ownsLinuxDoCheck,
    reconcileAccountStatus,
    recoveryRouteFocused,
    revokeAutomatic,
    publishLinuxDoCheck,
    setLinuxDoWebViewError,
    unmountDocumentForCheck
  ]);
  useCommitRefValue(checkLinuxDoCookieRef, checkLinuxDoCookie);

  const cancelLinuxDoCheckForInactiveApp = useCallback(() => {
    if (linuxDoCloseRef.current.cancelBackgroundLogin()) {
      finishActiveTrace('canceled', { reason: 'canceled' });
      onQueuedLinuxDoLoginCanceledRef.current();
    }
    cancelLinuxDoEgressProbe('background');
    const session = panel.current.recovery;
    if (session?.phase === 'checking') {
      ++linuxDoVerificationGenerationRef.current;
      publishLinuxDoCheck(null, 'background');
      cancelPendingTargets(session);
      if (isLinuxDoSurfaceVisible()) onLinuxDoSurfaceClosed(interruptedRecoveryClose(panel.current));
      finishActiveTrace('canceled', { reason: 'canceled' });
    }
    if (!isLinuxDoSurfaceVisible() || linuxDoActiveCheckRef.current === null) return;
    publishLinuxDoCheck(null);
    finishActiveTrace('canceled', { reason: 'canceled' });
  }, [
    cancelLinuxDoEgressProbe,
    cancelPendingTargets,
    finishActiveTrace,
    publishLinuxDoCheck,
    isLinuxDoSurfaceVisible,
    onLinuxDoSurfaceClosed
  ]);

  return {
    checking,
    observeLinuxDoForumDocument,
    beginLinuxDoDocumentNavigation,
    recordLinuxDoVerificationPageEvent,
    retryLinuxDoRecovery,
    changeLinuxDoPanel,
    checkLinuxDoCookie,
    closeLinuxDoPanel,
    handleLinuxDoMessage,
    retireLinuxDoWebViewForClear,
    resetLinuxDoWebView,
    setLinuxDoWebViewErrorForSession,
    setLoadingLinuxDoPageForSession,
    showLinuxDoVerification,
    tryLinuxDoPostChallengeCheck,
    showNodeSeekVerification,
    cancelLinuxDoCheckForInactiveApp
  };
}
