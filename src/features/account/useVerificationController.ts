import { hashKey } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import { isRecord } from '@/domain/forum/html';
import { forumReadOperationIsPublic, type ForumReadOperation } from '@/domain/forum/readPlan';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { sanitizeWebViewUserAgent, diagnosticUserAgentHash } from '@/platform/android/userAgent';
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
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { shouldOpenLoginWebViewUrl } from '@/platform/network/loginWebViewNavigation';
import { startCloudflareEgressProbe } from '@/platform/network/cloudflareEgressDiagnostics';
import {
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from '@/platform/network/linuxDoLoginInitialization';
import type { Fetcher } from '@/platform/network/request';
import { appQueryClient } from '@/platform/query/serverState';
import type { AccountReconcileResult, LinuxDoReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRecovery, LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';

const LINUXDO_PANEL_CLOSE_SETTLE_MS = 350;
const LINUXDO_ORIGIN = 'https://linux.do';

type Ref<T> = RefObject<T>;
type AutoCheckReason = NonNullable<DiagnosticFields['autoCheckReason']>;

type PostChallengePhase = 'armed' | 'waiting' | 'consumed';

type PostChallengeCheck =
  | { phase: 'unarmed' }
  | {
      phase: PostChallengePhase;
      webViewKey: number;
      generation: number;
      scope: string;
      documentInstance?: string;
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
  observation: { phase: 'unobserved' } | { phase: 'observed'; page: ObservedLinuxDoPage };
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

function observedLinuxDoPage(observation: LinuxDoDocumentState['observation']) {
  return observation.phase === 'observed' ? observation.page : null;
}

function probeDocumentKey(probe: LinuxDoDocumentState['probe']) {
  return probe.phase === 'empty' ? undefined : probe.documentKey;
}

function queryUpdateStamp(query: { state: { errorUpdateCount: number; dataUpdateCount?: number } }) {
  return `${query.state.errorUpdateCount}:${query.state.dataUpdateCount ?? 0}`;
}

function parseTrustedLinuxDoPathname(url?: string) {
  if (typeof url !== 'string' || !/^https:\/\/linux\.do(?:\/|$|\?|#)/.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== LINUXDO_ORIGIN || parsed.username || parsed.password || parsed.port) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

function parseLinuxDoDocumentKey(documentKey: unknown, nativeUrl: string) {
  if (typeof documentKey !== 'string' || documentKey.length > 2048) return null;
  const clockSeparator = documentKey.lastIndexOf(':');
  if (clockSeparator <= 0) return null;
  const documentUrl = documentKey.slice(0, clockSeparator);
  const documentClock = documentKey.slice(clockSeparator + 1);
  if (!/^https:\/\/linux\.do\//.test(documentUrl)) return null;
  // Android's WebMessageListener reports the sender origin; the legacy bridge reports its full URL.
  if (nativeUrl !== LINUXDO_ORIGIN && nativeUrl !== `${LINUXDO_ORIGIN}/` && nativeUrl !== documentUrl) return null;
  if (!/^\d+(?:\.\d+)?$/.test(documentClock)) return null;
  const clockNum = Number(documentClock);
  if (!Number.isFinite(clockNum) || !(clockNum > 0)) return null;
  const pathname = parseTrustedLinuxDoPathname(documentUrl);
  if (!pathname) return null;
  return {
    documentKey,
    documentClock: clockNum,
    documentInstance: `${LINUXDO_ORIGIN}:${documentClock}`,
    pathname
  };
}

function revocationReasonForCheckpoint(reason: NonNullable<DiagnosticFields['egressCheckpoint']>): AutoCheckReason {
  if (reason === 'close' || reason === 'unmount') return 'revoked-close';
  if (reason === 'refresh') return 'revoked-refresh';
  if (reason === 'background') return 'revoked-background';
  if (reason === 'webview-error') return 'revoked-error';
  if (reason === 'check') return 'revoked-manual';
  return 'revoked-navigation';
}

type LinuxDoVerificationPhase = 'idle' | 'preparing' | 'awaiting-clearance' | 'checking-clearance';

type RecoveryTarget = {
  id: string;
  recovery: LinuxDoVerificationRecovery;
  outcome: 'pending' | LinuxDoReadResumeOutcome;
  error?: string;
};

export type LinuxDoRecoveryPanel = {
  phase: 'idle' | 'web' | 'checking' | 'result';
  dedicated: boolean;
  routeKey?: string;
  results: { kind: 'page' | 'reading'; outcome: RecoveryTarget['outcome']; error?: string }[];
};

export type LinuxDoVerificationPageEvent = Required<Pick<DiagnosticFields, 'verificationPage' | 'verificationAction'>> &
  Partial<Pick<DiagnosticFields, 'status' | 'hasLoadError' | 'isDocumentUrlMatch' | 'reason'>>;

export type LinuxDoForumDocumentEvent = 'navigation' | 'challenge-return';

type RecoverySession = {
  scope: string;
  phase: Exclude<LinuxDoRecoveryPanel['phase'], 'idle'>;
  dedicated: boolean;
  routeKey?: string;
  targets: RecoveryTarget[];
  lastCheckTraceId?: string;
};

function interruptedRecoveryClose(session: RecoverySession) {
  return {
    authoritativeResult: session.dedicated,
    reason: session.dedicated ? 'authoritative-recovery' : 'initialization-incomplete'
  } as const;
}

type LinuxDoCheckOwner = {
  requestId: number;
  generation: number;
  webViewSession: number;
} & ({ kind: 'account' } | { kind: 'recovery'; session: RecoverySession; controller: AbortController });

type QueuedLinuxDoVerification =
  | { phase: 'empty' }
  | { phase: 'login-pending'; trace: DiagnosticTrace; startAtChallenge: boolean }
  | {
      phase: 'verification-pending';
      trace: DiagnosticTrace;
      message: string;
      promise: Promise<boolean>;
      request?: LinuxDoVerificationRequest;
      routeKey?: string;
      resolve: (accepted: boolean) => void;
    };

type LinuxDoCloseHandoff = {
  closing: { phase: 'idle' } | { phase: 'closing'; session: number };
  request: QueuedLinuxDoVerification;
  timer: ReturnType<typeof setTimeout> | null;
};

const LINUXDO_ANONYMOUS_QUERY_OPERATIONS: Readonly<Record<string, ForumReadOperation>> = {
  categories: 'categories',
  feed: 'feed',
  topic: 'topic',
  'topic-reply': 'reply',
  user: 'user-profile'
};

export function linuxDoRecoveryScopeKey(
  snapshot: Pick<SessionRuntimeSnapshot, 'identityKey' | 'identityTrust' | 'sessionEpoch' | 'sourceEnabled'>
) {
  return JSON.stringify([
    snapshot.identityKey,
    snapshot.identityTrust,
    snapshot.sessionEpoch,
    snapshot.sourceEnabled !== false
  ]);
}

function parseLinuxDoRecoveryScope(scope: string) {
  if (!scope) return null;
  try {
    const parsed: unknown = JSON.parse(scope);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 4 ||
      typeof parsed[0] !== 'string' ||
      (parsed[1] !== 'confirmed' && parsed[1] !== 'none' && parsed[1] !== 'unknown') ||
      typeof parsed[2] !== 'number' ||
      !Number.isSafeInteger(parsed[2]) ||
      typeof parsed[3] !== 'boolean'
    )
      return null;
    return {
      identityKey: parsed[0],
      identityTrust: parsed[1] as SessionRuntimeSnapshot['identityTrust'],
      sessionEpoch: parsed[2],
      sourceEnabled: parsed[3]
    };
  } catch {
    return null;
  }
}

function isConfirmedAnonymousRecoveryScope(scope: string) {
  const parsed = parseLinuxDoRecoveryScope(scope);
  return (
    parsed !== null &&
    parsed.identityKey === 'linuxdo:anonymous' &&
    parsed.identityTrust === 'none' &&
    parsed.sourceEnabled
  );
}

function isUnknownRecoveryScope(scope: string) {
  const parsed = parseLinuxDoRecoveryScope(scope);
  return parsed !== null && parsed.identityTrust === 'unknown';
}

function readPlanScopeAllowsLinuxDoAnonymous(source: 'linuxdo' | 'all', scope: unknown) {
  if (typeof scope !== 'string') return false;
  return source === 'linuxdo' ? scope === 'public:omit' : scope.split(',').includes('linuxdo:public:omit');
}

function linuxDoRecoveryAllowsAnonymousAccess(recovery: LinuxDoVerificationRecovery) {
  if ('kind' in recovery) return false;
  const { queryKey } = recovery;
  if (!Array.isArray(queryKey) || queryKey[0] !== 'forum') return false;
  const source = queryKey[1];
  const kind = queryKey[2];
  if ((source !== 'linuxdo' && source !== 'all') || typeof kind !== 'string') return false;
  if (source === 'all' && kind !== 'feed' && kind !== 'categories') return false;
  const operation = LINUXDO_ANONYMOUS_QUERY_OPERATIONS[kind];
  if (!operation || !forumReadOperationIsPublic('linuxdo', operation)) return false;
  const params = queryKey[3];
  if (!isRecord(params) || !readPlanScopeAllowsLinuxDoAnonymous(source, params.readPlanScope)) return false;
  if (source === 'linuxdo' && kind === 'topic' && queryKey[4] === 'replies') {
    if (!forumReadOperationIsPublic('linuxdo', 'replies')) return false;
    const replyParams = queryKey[5];
    if (!isRecord(replyParams) || !readPlanScopeAllowsLinuxDoAnonymous(source, replyParams.readPlanScope)) return false;
  }
  for (let index = 4; index < queryKey.length; index += 1) {
    const segment = queryKey[index];
    if (
      isRecord(segment) &&
      'readPlanScope' in segment &&
      !readPlanScopeAllowsLinuxDoAnonymous(source, segment.readPlanScope)
    )
      return false;
  }
  return true;
}

function isActiveRecoveryQuery(recovery: LinuxDoVerificationRecovery) {
  if ('kind' in recovery) return recovery.isCurrent();
  if (recovery.isCurrent) return recovery.isCurrent();
  return (
    appQueryClient
      .getQueryCache()
      .find({
        queryKey: recovery.queryKey,
        exact: true
      })
      ?.isActive() === true
  );
}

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
  getLinuxDoSurfaceGeneration = () => undefined,
  canOpenLinuxDoPanel = () => true,
  awaitLinuxDoCookieHandoff = async () => undefined,
  awaitLinuxDoWebViewUnmount = async () => undefined,
  handoffLinuxDoCookies = awaitLinuxDoCookieHandoff,
  getRecoveryScope = () => '',
  onRecoveryStateChanged = () => undefined,
  changeNodeSeekLoginPanel,
  checkingRequestIdRef,
  closeYaohuoLoginPanel,
  commitLinuxDoWebViewUserAgent,
  linuxDoWebViewMountTimerRef,
  linuxDoWebViewRef,
  linuxDoWebViewSessionRef,
  isLinuxDoSurfaceVisible,
  isRecoveryRouteFocused,
  notify,
  onQueuedLinuxDoLoginCanceled = () => undefined,
  onBeforeLinuxDoSurfaceOpened = () => undefined,
  onLoginWebViewFailure,
  onLinuxDoSurfaceClosed = () => undefined,
  onLinuxDoSurfaceOpened = () => undefined,
  prepareLinuxDoCookieResponseBarrier,
  reconcileAccountStatus,
  setChecking,
  setLinuxDoWebViewError,
  setLinuxDoWebViewKey,
  setLoadingLinuxDoPage,
  setMountLinuxDoWebView,
  updateLinuxDoSession,
  updateNodeSeekSession
}: {
  fetcher?: Fetcher;
  getLinuxDoSurfaceGeneration?: () => number | undefined;
  canOpenLinuxDoPanel?: () => boolean;
  awaitLinuxDoCookieHandoff?: () => Promise<void>;
  awaitLinuxDoWebViewUnmount?: () => Promise<void>;
  handoffLinuxDoCookies?: (parentTraceId?: string) => Promise<void>;
  getRecoveryScope?: () => string;
  onRecoveryStateChanged?: (panel: LinuxDoRecoveryPanel) => void;
  changeNodeSeekLoginPanel: (visible: boolean, closeReason?: AuthSurfaceCloseReason) => void;
  checkingRequestIdRef: Ref<number>;
  closeYaohuoLoginPanel: (reason?: AuthSurfaceCloseReason) => void;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  linuxDoWebViewMountTimerRef: Ref<ReturnType<typeof setTimeout> | null>;
  linuxDoWebViewRef: Ref<WebView | null>;
  linuxDoWebViewSessionRef: Ref<number>;
  isLinuxDoSurfaceVisible: () => boolean;
  isRecoveryRouteFocused?: (routeKey: string) => boolean;
  notify: (message: string) => void;
  onQueuedLinuxDoLoginCanceled?: () => void;
  onBeforeLinuxDoSurfaceOpened?: () => void;
  onLoginWebViewFailure: (site: 'linuxdo', attempt: number, reason: LoginWebViewFailureReason) => void;
  onLinuxDoSurfaceClosed?: (options: {
    handoff?: { keepTicket: boolean };
    authoritativeResult: boolean;
    reason: AuthSurfaceCloseReason;
    parentTraceId?: string;
  }) => void;
  onLinuxDoSurfaceOpened?: (options: { accountBarrier: boolean }) => void;
  prepareLinuxDoCookieResponseBarrier?: () => Promise<void>;
  reconcileAccountStatus: (
    source: 'linuxdo',
    options?: { publishAnonymous: boolean }
  ) => Promise<AccountReconcileResult>;
  setChecking: Dispatch<SetStateAction<boolean>>;
  setLinuxDoWebViewError: Dispatch<SetStateAction<string>>;
  setLinuxDoWebViewKey: Dispatch<SetStateAction<number>>;
  setLoadingLinuxDoPage: Dispatch<SetStateAction<boolean>>;
  setMountLinuxDoWebView: Dispatch<SetStateAction<boolean>>;
  updateLinuxDoSession: (event: SiteSessionEvent) => void;
  updateNodeSeekSession: (event: SiteSessionEvent) => void;
}) {
  const linuxDoVerificationTraceRef = useRef<DiagnosticTrace | null>(null);
  const getLinuxDoSurfaceGenerationRef = useCommittedRef(getLinuxDoSurfaceGeneration);
  const linuxDoVerificationPhaseRef = useRef<LinuxDoVerificationPhase>('idle');
  const linuxDoVerificationGenerationRef = useRef(0);
  const standaloneVerification = useRef(false);
  const linuxDoEgressSequenceRef = useRef(0);
  const postChallengeWaitTokenRef = useRef(0);
  const linuxDoDocumentRef = useRef<LinuxDoDocumentState>({
    automatic: { phase: 'unarmed' },
    mainSiteEntered: false,
    observation: { phase: 'unobserved' },
    probe: { phase: 'empty' },
    retiredDocumentInstances: new Set()
  });
  const linuxDoInitializationConfirmedRef = useRef(false);
  const linuxDoTerminalWebViewSessionRef = useRef<number | null>(null);
  const recoverySessionRef = useRef<RecoverySession | null>(null);
  const canceledQueriesRef = useRef(new WeakMap<object, string>());
  const dismissedRecoveryGroups = useRef(new WeakSet<object>());
  const recoveryRouteFocused = useCallback(() => {
    const routeKey = recoverySessionRef.current?.routeKey;
    return !routeKey || isRecoveryRouteFocused?.(routeKey) !== false;
  }, [isRecoveryRouteFocused]);
  const linuxDoCanceledRecoveriesRef = useRef(new WeakSet<LinuxDoVerificationRecovery>());
  const linuxDoActiveCheckRef = useRef<LinuxDoCheckOwner | null>(null);
  const checkLinuxDoCookieRef = useRef<() => Promise<void>>(async () => undefined);
  const linuxDoCloseRef = useRef<LinuxDoCloseHandoff>({
    closing: { phase: 'idle' },
    request: { phase: 'empty' },
    timer: null
  });
  const onQueuedLinuxDoLoginCanceledRef = useCommittedRef(onQueuedLinuxDoLoginCanceled);
  const changeLinuxDoPanelRef = useRef<(visible: boolean, startAtChallenge?: boolean) => boolean>(() => false);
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
        automatic.scope !== getRecoveryScope()
      )
        return false;
      const page = observedLinuxDoPage(doc.observation);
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
        linuxDoDocumentRef.current.observation.phase === 'unobserved' && automatic.expectedPathname === nextPathname;
      automatic.phase = 'armed';
      automatic.documentInstance = undefined;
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
        revokeAutomatic(revokeReason ?? revocationReasonForCheckpoint(reason));
      }
      const trace = linuxDoVerificationTraceRef.current;
      const snapshot = current.phase === 'empty' ? undefined : current.probe.snapshot();
      const page = observedLinuxDoPage(linuxDoDocumentRef.current.observation);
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

  const publishRecovery = useCallback(
    (startAtChallenge = false) => {
      const session = recoverySessionRef.current;
      onRecoveryStateChanged({
        phase: session?.phase || 'idle',
        dedicated: session?.dedicated ?? startAtChallenge,
        routeKey: session?.routeKey,
        results:
          session?.targets.map(({ recovery, outcome, error }) => ({
            kind: 'kind' in recovery ? 'reading' : 'page',
            outcome,
            error
          })) || []
      });
    },
    [onRecoveryStateChanged]
  );

  const cancelRecoveryTarget = useCallback((target: { recovery: LinuxDoVerificationRecovery }) => {
    if (linuxDoCanceledRecoveriesRef.current.has(target.recovery)) return;
    linuxDoCanceledRecoveriesRef.current.add(target.recovery);
    if ('kind' in target.recovery) target.recovery.cancel();
    else {
      if (target.recovery.cancel) target.recovery.cancel();
      else void appQueryClient.cancelQueries({ queryKey: target.recovery.queryKey, exact: true });
    }
  }, []);

  const invalidateLinuxDoCheck = useCallback(
    (reason?: 'unmount') => {
      const check = linuxDoActiveCheckRef.current;
      linuxDoActiveCheckRef.current = null;
      checkingRequestIdRef.current += 1;
      if (check?.kind === 'recovery') check.controller.abort();
      if (reason !== 'unmount') setChecking(false);
    },
    [checkingRequestIdRef, setChecking]
  );

  useEffect(
    () => () => {
      cancelLinuxDoEgressProbe('unmount');
      ++linuxDoVerificationGenerationRef.current;
      invalidateLinuxDoCheck('unmount');
      recoverySessionRef.current?.targets
        .filter((target) => target.outcome !== 'completed')
        .forEach(cancelRecoveryTarget);
      recoverySessionRef.current = null;
      const queued = linuxDoCloseRef.current.request;
      if (queued.phase !== 'empty')
        finishDiagnosticTrace(queued.trace, 'canceled', { source: 'linuxdo', reason: 'canceled' });
      if (queued.phase === 'verification-pending') {
        if (queued.request && 'resume' in queued.request) cancelRecoveryTarget({ recovery: queued.request });
        queued.resolve(false);
      }
      linuxDoCloseRef.current.request = { phase: 'empty' };
      if (linuxDoVerificationTraceRef.current) {
        finishDiagnosticTrace(linuxDoVerificationTraceRef.current, 'canceled', {
          source: 'linuxdo',
          reason: 'canceled'
        });
        linuxDoVerificationTraceRef.current = null;
      }
      if (linuxDoWebViewMountTimerRef.current) clearTimeout(linuxDoWebViewMountTimerRef.current);
      if (linuxDoCloseRef.current.timer) clearTimeout(linuxDoCloseRef.current.timer);
    },
    [cancelLinuxDoEgressProbe, cancelRecoveryTarget, invalidateLinuxDoCheck, linuxDoWebViewMountTimerRef]
  );

  const validateRecoveryTargets = useCallback(
    (session: RecoverySession, anonymousOnly = false) => {
      for (const target of session.targets) {
        if (target.outcome !== 'pending' && target.outcome !== 'verification-required') continue;
        const recovery = target.recovery;
        const anonymousDisallowed = anonymousOnly && !linuxDoRecoveryAllowsAnonymousAccess(recovery);
        if (
          anonymousDisallowed ||
          session.scope !== getRecoveryScope() ||
          !isActiveRecoveryQuery(recovery) ||
          ('kind' in recovery && recovery.isExpired?.())
        ) {
          target.outcome = 'stale';
          markReadingRecovery(linuxDoVerificationTraceRef.current, recovery, 'stale');
          target.error =
            'kind' in recovery
              ? '待同步阅读记录已过期或失效，本次未补发。'
              : anonymousDisallowed
                ? '当前为未登录状态，无法继续该账号读取。'
                : '原页面已离开或账号已变化。';
          cancelRecoveryTarget(target);
        }
      }
      return session.targets.some(
        (target) => target.outcome === 'pending' || target.outcome === 'verification-required'
      );
    },
    [cancelRecoveryTarget, getRecoveryScope]
  );

  const finishLinuxDoVerificationTrace = useCallback(
    (trace: DiagnosticTrace, outcome: DiagnosticOutcome, fields: DiagnosticFields = {}) => {
      if (linuxDoVerificationTraceRef.current !== trace) {
        return;
      }
      finishDiagnosticTrace(trace, outcome, { source: 'linuxdo', ...fields });
      linuxDoVerificationTraceRef.current = null;
    },
    []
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
      parentTraceId: recoverySessionRef.current?.lastCheckTraceId,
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
    const page = observedLinuxDoPage(linuxDoDocumentRef.current.observation);
    const probe = linuxDoDocumentRef.current.probe;
    if (automatic.phase !== 'armed' || !page) return;
    if (automatic.scope !== getRecoveryScope()) {
      revokeAutomatic('revoked-scope');
      return;
    }
    const entryStillValid =
      automatic.webViewKey === linuxDoWebViewSessionRef.current &&
      automatic.generation === linuxDoVerificationGenerationRef.current &&
      isLinuxDoSurfaceVisible() &&
      canOpenLinuxDoPanel() &&
      linuxDoActiveCheckRef.current === null &&
      (!recoverySessionRef.current || recoverySessionRef.current.phase === 'web');
    if (!entryStillValid) {
      revokeAutomatic('skipped-stale-callback');
      return;
    }
    if (page.pageStatus === 'unknown' || page.hasChallengeMarker !== false) return;
    if (!recoveryRouteFocused()) {
      recordAutoCheckReason('skipped-unfocused', automatic.webViewKey);
      return;
    }
    if (probe.phase === 'stopped') {
      recordAutoCheckReason('skipped-probe-stopped', automatic.webViewKey);
      return;
    }
    if (probe.phase === 'active' && probe.documentInstance !== page.documentInstance) return;
    const waitToken = ++postChallengeWaitTokenRef.current;
    const expectedProbe = probe.phase === 'active' ? probe.probe : null;
    const expectedDocumentInstance = page.documentInstance;
    const expectedWebViewKey = automatic.webViewKey;
    const expectedGeneration = automatic.generation;
    const expectedScope = automatic.scope;
    automatic.documentInstance = expectedDocumentInstance;
    automatic.waitToken = waitToken;
    automatic.phase = 'waiting';
    if (expectedProbe) recordAutoCheckReason('waiting-probe', expectedWebViewKey);
    // A diagnostic failure or timeout is still a completion, never a business verdict.
    void (expectedProbe?.settled || Promise.resolve()).then(() => {
      const scopeMatches = expectedScope === getRecoveryScope();
      const currentDoc = linuxDoDocumentRef.current;
      const currentProbe = currentDoc.probe;
      const currentPage = observedLinuxDoPage(currentDoc.observation);
      const focused = recoveryRouteFocused();
      const sameWait =
        currentDoc.automatic === automatic && automatic.phase === 'waiting' && automatic.waitToken === waitToken;
      if (!sameWait) {
        recordAutoCheckReason('skipped-stale-callback', expectedWebViewKey);
        return;
      }
      if (!scopeMatches) {
        revokeAutomatic('revoked-scope');
        return;
      }
      const probeValid =
        expectedProbe === null
          ? currentProbe.phase === 'empty'
          : currentProbe.phase === 'active' &&
            currentProbe.probe === expectedProbe &&
            currentProbe.documentInstance === expectedDocumentInstance;
      const recoveryStillValid =
        expectedWebViewKey === linuxDoWebViewSessionRef.current &&
        expectedGeneration === linuxDoVerificationGenerationRef.current &&
        isLinuxDoSurfaceVisible() &&
        canOpenLinuxDoPanel() &&
        linuxDoActiveCheckRef.current === null &&
        (!recoverySessionRef.current || recoverySessionRef.current.phase === 'web') &&
        probeValid &&
        currentPage !== null &&
        currentPage.documentInstance === expectedDocumentInstance;
      if (!recoveryStillValid) {
        revokeAutomatic('skipped-stale-callback');
        return;
      }
      if (!focused) {
        automatic.phase = 'armed';
        automatic.waitToken = ++postChallengeWaitTokenRef.current;
        recordAutoCheckReason('skipped-unfocused', expectedWebViewKey);
        return;
      }
      if (currentPage.pageStatus === 'unknown' || currentPage.hasChallengeMarker !== false) {
        automatic.phase = 'armed';
        automatic.waitToken = ++postChallengeWaitTokenRef.current;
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
        (recoverySessionRef.current && recoverySessionRef.current.phase !== 'web')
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
      if (!isLinuxDoSurfaceVisible() && !recoverySessionRef.current) return;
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
      linuxDoDocumentRef.current.observation = { phase: 'unobserved' };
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

  const retireLinuxDoWebViewForClear = useCallback(() => {
    const documentKey = nextLinuxDoWebViewSession('refresh');
    if (linuxDoWebViewMountTimerRef.current) clearTimeout(linuxDoWebViewMountTimerRef.current);
    linuxDoWebViewMountTimerRef.current = null;
    linuxDoWebViewRef.current?.stopLoading();
    setLoadingLinuxDoPage(false);
    setMountLinuxDoWebView(false);
    return documentKey;
  }, [
    linuxDoWebViewMountTimerRef,
    linuxDoWebViewRef,
    nextLinuxDoWebViewSession,
    setLoadingLinuxDoPage,
    setMountLinuxDoWebView
  ]);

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
      if (webViewKey !== linuxDoWebViewSessionRef.current || !isLinuxDoSurfaceVisible() || !canOpenLinuxDoPanel())
        return;
      const doc = linuxDoDocumentRef.current;
      const hasBoundDocument =
        doc.probe.phase !== 'empty' ||
        doc.observation.phase === 'observed' ||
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
      const priorPage = observedLinuxDoPage(doc.observation);
      if (priorPage) doc.retiredDocumentInstances.add(priorPage.documentInstance);
      if (doc.probe.phase !== 'empty') doc.retiredDocumentInstances.add(doc.probe.documentInstance);
      linuxDoDocumentRef.current.observation = { phase: 'unobserved' };
      linuxDoInitializationConfirmedRef.current = false;
      if (linuxDoActiveCheckRef.current !== null) {
        invalidateLinuxDoCheck();
        linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
        const trace = linuxDoVerificationTraceRef.current;
        if (trace) finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'stale' });
      }
    },
    [
      canContinueAfterChallenge,
      cancelLinuxDoEgressProbe,
      canOpenLinuxDoPanel,
      continueAfterChallenge,
      finishLinuxDoVerificationTrace,
      invalidateLinuxDoCheck,
      isLinuxDoSurfaceVisible,
      linuxDoWebViewSessionRef
    ]
  );

  const setLinuxDoWebViewErrorForSession = useCallback(
    (value: string, webViewKey?: number, credentialAttempt = 0) => {
      if (webViewKey !== undefined && webViewKey !== linuxDoWebViewSessionRef.current) {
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
    if (
      !canOpenLinuxDoPanel() ||
      linuxDoCloseRef.current.closing.phase === 'closing' ||
      (recoverySessionRef.current && recoverySessionRef.current.phase !== 'web')
    )
      return;
    invalidateLinuxDoCheck();
    const session = recoverySessionRef.current;
    if (session && !validateRecoveryTargets(session)) {
      session.phase = 'result';
      nextLinuxDoWebViewSession('refresh');
      linuxDoWebViewRef.current?.stopLoading();
      setMountLinuxDoWebView(false);
      setLoadingLinuxDoPageForSession(false);
      void awaitLinuxDoWebViewUnmount().then(() => {
        if (recoverySessionRef.current === session && isLinuxDoSurfaceVisible())
          onLinuxDoSurfaceClosed(interruptedRecoveryClose(session));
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
    if (linuxDoWebViewMountTimerRef.current) {
      clearTimeout(linuxDoWebViewMountTimerRef.current);
      linuxDoWebViewMountTimerRef.current = null;
    }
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
    if (prepareLinuxDoCookieResponseBarrier) {
      void prepareLinuxDoCookieResponseBarrier().then(mount, () => {
        setLoadingLinuxDoPageForSession(false, nextSession);
        setLinuxDoWebViewErrorForSession('登录会话交接未完成，请点击刷新页面重试。', nextSession);
      });
    } else mount();
  }, [
    awaitLinuxDoWebViewUnmount,
    canOpenLinuxDoPanel,
    onLinuxDoSurfaceClosed,
    publishRecovery,
    validateRecoveryTargets,
    currentLinuxDoVerificationTrace,
    invalidateLinuxDoCheck,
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
      authoritativeResult = false,
      handoff?: { keepTicket: boolean }
    ) => {
      const session = recoverySessionRef.current;
      if (!isLinuxDoSurfaceVisible() && !session && linuxDoCloseRef.current.closing.phase === 'idle') return;
      const userDismissed = reason === 'close-button' || reason === 'hardware-back';
      const cancelOnClose = (target: { recovery: LinuxDoVerificationRecovery }) => {
        const { recovery } = target;
        if (userDismissed && !('kind' in recovery)) {
          if (recovery.dismissalGroup) dismissedRecoveryGroups.current.add(recovery.dismissalGroup);
          const query = appQueryClient.getQueryCache().find({ queryKey: recovery.queryKey, exact: true });
          if (query) canceledQueriesRef.current.set(query, queryUpdateStamp(query));
        }
        cancelRecoveryTarget(target);
      };
      const page = observedLinuxDoPage(linuxDoDocumentRef.current.observation);
      // The page permits cookie handoff; Account still confirms identity after unmount.
      const initializedDocument =
        page?.pageStatus === 'logged-in' && page.hasSessionInitialization === true && page.hasChallengeMarker === false;
      if (
        !authoritativeResult &&
        reason !== 'authoritative-recovery' &&
        reason !== 'source-disabled' &&
        (!standaloneVerification.current || linuxDoDocumentRef.current.mainSiteEntered) &&
        !linuxDoInitializationConfirmedRef.current &&
        !initializedDocument
      )
        reason = 'initialization-incomplete';
      cancelLinuxDoEgressProbe('close');
      if (session && cancelCurrentRecovery) {
        session.targets.filter((target) => target.outcome !== 'completed').forEach(cancelOnClose);
        if (session.targets.some((target) => 'kind' in target.recovery && target.outcome !== 'completed'))
          notify('本次阅读同步已停止，未确认的请求不会重发。');
      }
      recoverySessionRef.current = null;
      standaloneVerification.current = false;
      if (linuxDoCloseRef.current.closing.phase === 'idle') {
        publishRecovery();
        linuxDoVerificationGenerationRef.current += 1;
        invalidateLinuxDoCheck();
      }
      if (cancelCurrentRecovery) {
        const queuedRecovery = linuxDoCloseRef.current.request;
        if (queuedRecovery.phase !== 'empty')
          finishDiagnosticTrace(queuedRecovery.trace, 'canceled', {
            source: 'linuxdo',
            reason: 'canceled',
            closeReason: reason
          });
        if (queuedRecovery.phase === 'verification-pending') {
          if (queuedRecovery.request && 'resume' in queuedRecovery.request)
            cancelOnClose({ recovery: queuedRecovery.request });
          queuedRecovery.resolve(false);
        } else if (queuedRecovery.phase === 'login-pending' && !handoff) onQueuedLinuxDoLoginCanceledRef.current();
        linuxDoCloseRef.current.request = { phase: 'empty' };
      }
      const trace = linuxDoVerificationTraceRef.current;
      if (trace) {
        markDiagnosticStage(trace, 'apply', {
          source: 'linuxdo',
          state: 'linuxdo-panel-closed'
        });
        if (!authoritativeResult) {
          finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled', closeReason: reason });
        }
      }
      if (linuxDoCloseRef.current.closing.phase === 'closing') {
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
      linuxDoCloseRef.current.closing = { phase: 'closing', session: nextSession };
      if (linuxDoWebViewMountTimerRef.current) {
        clearTimeout(linuxDoWebViewMountTimerRef.current);
        linuxDoWebViewMountTimerRef.current = null;
      }
      if (linuxDoCloseRef.current.timer) {
        clearTimeout(linuxDoCloseRef.current.timer);
        linuxDoCloseRef.current.timer = null;
      }
      const settleClosingPanel = () => {
        if (
          linuxDoCloseRef.current.closing.phase !== 'closing' ||
          linuxDoCloseRef.current.closing.session !== nextSession ||
          isLinuxDoSurfaceVisible()
        ) {
          return;
        }
        linuxDoCloseRef.current.closing = { phase: 'idle' };
        linuxDoVerificationPhaseRef.current = 'idle';
        const queued = linuxDoCloseRef.current.request;
        linuxDoCloseRef.current.request = { phase: 'empty' };
        if (queued.phase === 'empty') {
          return;
        }
        if (queued.phase === 'login-pending') {
          const opened = changeLinuxDoPanelRef.current(true, queued.startAtChallenge);
          finishDiagnosticTrace(queued.trace, opened ? 'success' : 'blocked', {
            source: 'linuxdo',
            state: opened ? 'open' : 'disabled',
            isRecovery: false,
            ...(opened ? {} : { reason: 'source_disabled' })
          });
          if (!opened) onQueuedLinuxDoLoginCanceledRef.current();
          return;
        }
        const recovery = queued.request && 'resume' in queued.request ? queued.request : undefined;
        if (recovery && (linuxDoCanceledRecoveriesRef.current.has(recovery) || !isActiveRecoveryQuery(recovery))) {
          finishDiagnosticTrace(queued.trace, 'stale', { source: 'linuxdo', reason: 'stale' });
          queued.resolve(false);
          return;
        }
        const showQueued = showLinuxDoVerificationRef.current;
        if (!showQueued) {
          finishDiagnosticTrace(queued.trace, 'blocked', { source: 'linuxdo', reason: 'not_ready' });
          queued.resolve(false);
          return;
        }
        markDiagnosticStage(queued.trace, 'apply', { source: 'linuxdo', state: 'resuming' });
        void showQueued(queued.message, queued.request, queued.routeKey).then(
          (accepted) => {
            finishDiagnosticTrace(queued.trace, accepted ? 'success' : 'blocked', {
              source: 'linuxdo',
              state: accepted ? 'open' : 'read-blocked',
              isRecovery: Boolean(recovery),
              ...(accepted ? {} : { reason: 'not_ready' })
            });
            queued.resolve(accepted);
          },
          (error) => {
            finishDiagnosticTrace(queued.trace, 'failure', {
              source: 'linuxdo',
              reason: normalizeDiagnosticReason(error)
            });
            queued.resolve(false);
          }
        );
      };

      try {
        linuxDoWebViewRef.current?.stopLoading();
      } finally {
        setMountLinuxDoWebView(false);
        setLoadingLinuxDoPageForSession(false, nextSession);
        setLinuxDoWebViewErrorForSession('', nextSession);
        if (wasVisible) onLinuxDoSurfaceClosed({ authoritativeResult, reason, ...(handoff && { handoff }) });
        if (wasVisible && !session?.routeKey) {
          linuxDoCloseRef.current.timer = setTimeout(() => {
            linuxDoCloseRef.current.timer = null;
            settleClosingPanel();
          }, LINUXDO_PANEL_CLOSE_SETTLE_MS);
        } else {
          settleClosingPanel();
        }
      }
    },
    [
      cancelLinuxDoEgressProbe,
      cancelRecoveryTarget,
      publishRecovery,
      finishLinuxDoVerificationTrace,
      invalidateLinuxDoCheck,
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

  const changeLinuxDoPanel = useCallback(
    (visible: boolean, startAtChallenge = false) => {
      if (visible) {
        const trace = currentLinuxDoVerificationTrace('open');
        if (!canOpenLinuxDoPanel()) {
          markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'disabled' });
          finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'source_disabled' });
          return false;
        }
        if (linuxDoCloseRef.current.closing.phase === 'closing') {
          const queued = linuxDoCloseRef.current.request;
          if (queued.phase === 'verification-pending') {
            finishDiagnosticTrace(queued.trace, 'canceled', { source: 'linuxdo', reason: 'superseded' });
            if (queued.request && 'resume' in queued.request) cancelRecoveryTarget({ recovery: queued.request });
            queued.resolve(false);
          }
          linuxDoCloseRef.current.request = {
            phase: 'login-pending',
            startAtChallenge,
            trace:
              queued.phase === 'login-pending'
                ? queued.trace
                : beginDiagnosticTrace('webview', 'open', {
                    source: 'linuxdo',
                    state: 'queued',
                    isRecovery: false
                  })
          };
          markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'queued' });
          return true;
        }
        onBeforeLinuxDoSurfaceOpened();
        markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'open' });
        const takingOverDedicatedRecovery =
          linuxDoVerificationPhaseRef.current !== 'preparing' && recoverySessionRef.current?.dedicated === true;
        if (linuxDoVerificationPhaseRef.current !== 'preparing') {
          const session = recoverySessionRef.current;
          session?.targets.filter((target) => target.outcome !== 'completed').forEach(cancelRecoveryTarget);
          recoverySessionRef.current = null;
          standaloneVerification.current = startAtChallenge;
          publishRecovery(startAtChallenge);
          linuxDoVerificationGenerationRef.current += 1;
          invalidateLinuxDoCheck();
        }
        const wasVisible = isLinuxDoSurfaceVisible();
        if (!wasVisible || takingOverDedicatedRecovery) {
          onLinuxDoSurfaceOpened({ accountBarrier: !recoverySessionRef.current });
        }
        linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
        resetLinuxDoWebView();
        return true;
      }
      closeLinuxDoPanel();
      return true;
    },
    [
      cancelRecoveryTarget,
      publishRecovery,
      closeLinuxDoPanel,
      canOpenLinuxDoPanel,
      currentLinuxDoVerificationTrace,
      finishLinuxDoVerificationTrace,
      invalidateLinuxDoCheck,
      isLinuxDoSurfaceVisible,
      onBeforeLinuxDoSurfaceOpened,
      onLinuxDoSurfaceOpened,
      resetLinuxDoWebView
    ]
  );
  useCommitRefValue(changeLinuxDoPanelRef, changeLinuxDoPanel);

  const showLinuxDoVerification = useCallback(
    async (message = 'linux.do 需要完成 Cloudflare 验证', request?: LinuxDoVerificationRequest, routeKey?: string) => {
      const website = request && !('resume' in request) ? request : undefined;
      const recovery = request && 'resume' in request ? request : undefined;
      if (!canOpenLinuxDoPanel() || (website && !website.isCurrent())) return false;
      const previous = recoverySessionRef.current;
      if (
        !recovery &&
        (previous || isLinuxDoSurfaceVisible()) &&
        (!previous?.routeKey || (website && previous.routeKey === routeKey))
      )
        return true;
      if (recovery) {
        if (linuxDoCanceledRecoveriesRef.current.has(recovery) || !isActiveRecoveryQuery(recovery)) return false;
        if ('kind' in recovery && recovery.isExpired?.()) {
          recovery.cancel();
          linuxDoCanceledRecoveriesRef.current.add(recovery);
          notify('待同步阅读记录已过期或失效，本次未补发。');
          return false;
        }
        const id = 'kind' in recovery ? 'reading:' + recovery.batchId : hashKey(recovery.queryKey);
        if (!('kind' in recovery) && recovery.dismissalGroup) {
          if (recovery.explicit) dismissedRecoveryGroups.current.delete(recovery.dismissalGroup);
          else if (dismissedRecoveryGroups.current.has(recovery.dismissalGroup)) return false;
        }
        if (!('kind' in recovery) && !recovery.explicit) {
          const query = appQueryClient.getQueryCache().find({ queryKey: recovery.queryKey, exact: true });
          if (query && canceledQueriesRef.current.get(query) === queryUpdateStamp(query)) return false;
          if (query) canceledQueriesRef.current.delete(query);
        }
        const session = recoverySessionRef.current;
        if (session && (!session.routeKey || session.routeKey === routeKey)) {
          const index = session.targets.findIndex((target) => target.id === id);
          if (index < 0) {
            session.targets.push({ id, recovery, outcome: 'pending' });
            markReadingRecovery(currentLinuxDoVerificationTrace('open'), recovery, 'paused');
            publishRecovery();
          } else if (!('kind' in recovery) && !isActiveRecoveryQuery(session.targets[index].recovery)) {
            cancelRecoveryTarget(session.targets[index]);
            // Replace the target object so a late check cannot overwrite this attempt.
            session.targets[index] = { id, recovery, outcome: 'pending' };
            publishRecovery();
          }
          return true;
        }
      }
      if (previous?.routeKey && previous.routeKey !== routeKey) closeLinuxDoPanel(true, 'navigation-away');
      if (linuxDoCloseRef.current.closing.phase === 'closing') {
        const previousQueued = linuxDoCloseRef.current.request;
        if (
          previousQueued.phase === 'verification-pending' &&
          previousQueued.request === request &&
          previousQueued.routeKey === routeKey
        ) {
          markDiagnosticStage(previousQueued.trace, 'guard', {
            source: 'linuxdo',
            reason: 'duplicate',
            state: 'queued'
          });
          previousQueued.message = message;
          return previousQueued.promise;
        }
        if (previousQueued.phase !== 'empty')
          finishDiagnosticTrace(previousQueued.trace, 'canceled', { source: 'linuxdo', reason: 'superseded' });
        if (previousQueued.phase === 'verification-pending') {
          if (previousQueued.request && 'resume' in previousQueued.request)
            cancelRecoveryTarget({ recovery: previousQueued.request });
          previousQueued.resolve(false);
        } else if (previousQueued.phase === 'login-pending') onQueuedLinuxDoLoginCanceledRef.current();
        let resolveQueued!: (accepted: boolean) => void;
        const queuedPromise = new Promise<boolean>((resolve) => {
          resolveQueued = resolve;
        });
        linuxDoCloseRef.current.request = {
          phase: 'verification-pending',
          trace: beginDiagnosticTrace('webview', 'recover', {
            source: 'linuxdo',
            state: 'queued',
            isRecovery: Boolean(recovery)
          }),
          message,
          promise: queuedPromise,
          request,
          routeKey,
          resolve: resolveQueued
        };
        return queuedPromise;
      }
      if (recovery) {
        recoverySessionRef.current = {
          scope: getRecoveryScope(),
          phase: 'web',
          dedicated: !isLinuxDoSurfaceVisible(),
          routeKey: isLinuxDoSurfaceVisible() ? undefined : routeKey,
          targets: [
            {
              id: 'kind' in recovery ? 'reading:' + recovery.batchId : hashKey(recovery.queryKey),
              recovery,
              outcome: 'pending'
            }
          ]
        };
        publishRecovery();
        ++linuxDoVerificationGenerationRef.current;
        invalidateLinuxDoCheck();
        linuxDoVerificationPhaseRef.current = 'preparing';
        markReadingRecovery(startLinuxDoVerificationTrace('open'), recovery, 'paused');
        // Attaching recovery to manual login must preserve its current document.
        if (isLinuxDoSurfaceVisible()) return true;
      }
      changeNodeSeekLoginPanel(false, 'switch-surface');
      closeYaohuoLoginPanel('switch-surface');
      if (!changeLinuxDoPanel(true, Boolean(website))) {
        return false;
      }
      if (!request) {
        updateLinuxDoSession({ type: 'verification-started', at: new Date().toISOString() });
      }
      notify(message);
      return true;
    },
    [
      changeLinuxDoPanel,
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
      invalidateLinuxDoCheck,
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
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          userAgent?: string;
          documentKey?: string;
          status?: unknown;
          hasChallengeMarker?: unknown;
          hasSessionInitialization?: unknown;
        };
        const isEgressDocument =
          canOpenLinuxDoPanel() &&
          webViewKey !== undefined &&
          /^https:\/\/linux\.do(?:\/|$)/.test(event.nativeEvent.url);
        const parsedDocument =
          data.type === 'linuxdo-webview' && isEgressDocument
            ? parseLinuxDoDocumentKey(data.documentKey, event.nativeEvent.url)
            : null;
        const currentDocState = linuxDoDocumentRef.current;
        const currentObservedPage = observedLinuxDoPage(currentDocState.observation);
        const currentProbeState = currentDocState.probe;
        const isStoppedProbeDocument =
          currentProbeState.phase === 'stopped' &&
          (data.documentKey === currentProbeState.documentKey ||
            (parsedDocument !== null && parsedDocument.documentInstance === currentProbeState.documentInstance));
        const latestDocumentClock = Math.max(
          currentObservedPage?.documentClock ?? 0,
          currentProbeState.phase !== 'empty' ? currentProbeState.documentClock : 0
        );
        const isStaleDocument =
          parsedDocument !== null &&
          (currentDocState.retiredDocumentInstances.has(parsedDocument.documentInstance) ||
            (latestDocumentClock > 0 && parsedDocument.documentClock < latestDocumentClock));
        if (data.type === 'linuxdo-webview' && (isStoppedProbeDocument || isStaleDocument)) return;
        if (data.type === 'linuxdo-egress-probe') {
          if (
            isEgressDocument &&
            data.documentKey === probeDocumentKey(linuxDoDocumentRef.current.probe) &&
            linuxDoDocumentRef.current.probe.phase !== 'stopped'
          ) {
            const currentProbe = linuxDoDocumentRef.current.probe;
            if (currentProbe.phase !== 'empty') currentProbe.probe.receive(data);
          }
          return;
        }
        const pageStatus = data.status === 'logged-in' || data.status === 'logged-out' ? data.status : 'unknown';
        const hasChallengeMarker = typeof data.hasChallengeMarker === 'boolean' ? data.hasChallengeMarker : undefined;
        const hasSessionInitialization = data.hasSessionInitialization === true;
        const trace = linuxDoVerificationTraceRef.current;
        if (trace) {
          markDiagnosticStage(trace, 'parse', {
            source: 'linuxdo',
            messageRecognized: data.type === 'linuxdo-webview',
            ...(data.type === 'linuxdo-webview' ? { pageStatus, hasChallengeMarker, hasSessionInitialization } : {}),
            userAgentSource:
              data.type === 'linuxdo-webview' && typeof data.userAgent === 'string' ? 'webview' : 'unknown',
            ...(data.type === 'linuxdo-webview' && typeof data.userAgent === 'string'
              ? { userAgentHash: diagnosticUserAgentHash(sanitizeWebViewUserAgent(data.userAgent)) }
              : {})
          });
        }
        if (data.type === 'linuxdo-webview' && typeof data.userAgent === 'string') {
          const userAgent = sanitizeWebViewUserAgent(data.userAgent);
          if (userAgent) {
            commitLinuxDoWebViewUserAgent(userAgent);
          }
          const webView = linuxDoWebViewRef.current;
          if (fetcher && webView && !parsedDocument && trace) {
            markDiagnosticStage(trace, 'guard', { source: 'linuxdo', channel: 'webview', reason: 'invalid_response' });
          }
          if (parsedDocument && webViewKey !== undefined) {
            const currentDoc = linuxDoDocumentRef.current;
            const priorPage = observedLinuxDoPage(currentDoc.observation);
            const currentProbe = currentDoc.probe;
            const sameObservedDocument =
              priorPage !== null && priorPage.documentInstance === parsedDocument.documentInstance;
            const sameActiveProbe =
              currentProbe.phase === 'active' && currentProbe.documentInstance === parsedDocument.documentInstance;
            const isDocumentChange =
              (priorPage !== null && !sameObservedDocument) || (currentProbe.phase === 'active' && !sameActiveProbe);
            if (isDocumentChange) {
              if (priorPage) currentDoc.retiredDocumentInstances.add(priorPage.documentInstance);
              if (currentProbe.phase !== 'empty')
                currentDoc.retiredDocumentInstances.add(currentProbe.documentInstance);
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
            if (fetcher && webView && !sameActiveProbe) {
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
            linuxDoDocumentRef.current.observation = {
              phase: 'observed',
              page: {
                documentKey: parsedDocument.documentKey,
                documentInstance: parsedDocument.documentInstance,
                documentClock: parsedDocument.documentClock,
                pathname: parsedDocument.pathname,
                pageStatus,
                hasChallengeMarker,
                hasSessionInitialization,
                at: Date.now()
              }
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
    const session = recoverySessionRef.current;
    if (!session || session.phase !== 'result' || !canOpenLinuxDoPanel()) return;
    if (validateRecoveryTargets(session)) {
      session.phase = 'web';
      onBeforeLinuxDoSurfaceOpened();
      onLinuxDoSurfaceOpened({ accountBarrier: !session.dedicated });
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

  const checkRecovery = useCallback(
    async (session: RecoverySession) => {
      if (
        session.phase !== 'web' ||
        !canOpenLinuxDoPanel() ||
        !recoveryRouteFocused() ||
        linuxDoActiveCheckRef.current !== null
      )
        return;
      const check: LinuxDoCheckOwner = {
        kind: 'recovery',
        session,
        controller: new AbortController(),
        requestId: ++checkingRequestIdRef.current,
        generation: linuxDoVerificationGenerationRef.current,
        webViewSession: linuxDoWebViewSessionRef.current
      };
      linuxDoActiveCheckRef.current = check;
      const current = () =>
        recoverySessionRef.current === check.session &&
        (session.phase === 'web' || session.phase === 'checking') &&
        linuxDoActiveCheckRef.current === check &&
        checkingRequestIdRef.current === check.requestId &&
        linuxDoWebViewSessionRef.current === check.webViewSession &&
        check.generation === linuxDoVerificationGenerationRef.current &&
        session.scope === getRecoveryScope() &&
        (session.phase === 'checking' || isLinuxDoSurfaceVisible()) &&
        canOpenLinuxDoPanel();
      const trace = currentLinuxDoVerificationTrace('manual');
      session.lastCheckTraceId = trace.traceId;
      setChecking(true);
      setLinuxDoWebViewError('');
      try {
        if (
          !(await waitForLinuxDoLoginInitialization(
            () => observedLinuxDoPage(linuxDoDocumentRef.current.observation),
            current
          )) ||
          !current()
        )
          return;
        linuxDoInitializationConfirmedRef.current = true;
        session.phase = 'checking';
        publishRecovery();
        check.webViewSession = nextLinuxDoWebViewSession('check');
        if (linuxDoWebViewMountTimerRef.current) {
          clearTimeout(linuxDoWebViewMountTimerRef.current);
          linuxDoWebViewMountTimerRef.current = null;
        }
        linuxDoWebViewRef.current?.stopLoading();
        setMountLinuxDoWebView(false);
        setLoadingLinuxDoPage(false);
        validateRecoveryTargets(session);
        await awaitLinuxDoWebViewUnmount();
        if (!current()) return;
        let anonymousOnly = false;
        if (!session.dedicated) {
          await handoffLinuxDoCookies(trace.traceId);
          if (!current()) return;
          const result = await reconcileAccountStatus('linuxdo', { publishAnonymous: true });
          if (
            recoverySessionRef.current !== session ||
            linuxDoActiveCheckRef.current !== check ||
            checkingRequestIdRef.current !== check.requestId ||
            linuxDoWebViewSessionRef.current !== check.webViewSession ||
            check.generation !== linuxDoVerificationGenerationRef.current
          )
            return;
          if (result.status === 'stale') return;
          if (result.status === 'unknown') {
            if (result.errorInfo?.reason !== 'account_handoff_storage') throw new Error(result.error);
            for (const target of session.targets) {
              if (target.outcome !== 'pending' && target.outcome !== 'verification-required') continue;
              target.outcome = 'verification-required';
              target.error = result.error;
            }
            session.phase = 'result';
            publishRecovery();
            finishLinuxDoVerificationTrace(trace, 'failure', { reason: 'storage_error' });
            return;
          }
          const nextScope = getRecoveryScope();
          const scopeChanged = session.scope !== nextScope;
          const unknownIdentity = isUnknownRecoveryScope(session.scope) || isUnknownRecoveryScope(nextScope);
          const stablyAnonymous =
            result.status === 'anonymous' && !scopeChanged && isConfirmedAnonymousRecoveryScope(session.scope);
          if (
            result.status === 'changed' ||
            scopeChanged ||
            unknownIdentity ||
            (result.status === 'anonymous' && !stablyAnonymous)
          ) {
            closeLinuxDoPanel(true, 'authoritative-recovery', true);
            finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
            return;
          }
          if (!current()) return;
          anonymousOnly = stablyAnonymous;
        }
        onLinuxDoSurfaceClosed({
          authoritativeResult: true,
          reason: 'authoritative-recovery',
          parentTraceId: trace.traceId
        });
        await awaitLinuxDoCookieHandoff();
        if (!current()) return;
        validateRecoveryTargets(session, anonymousOnly);
        markDiagnosticStage(trace, 'apply', { source: 'linuxdo', state: 'resuming-read' });
        // Snapshot this check's targets; notifications arriving later wait for another explicit check.
        for (const target of [...session.targets]) {
          if (!current()) return;
          validateRecoveryTargets(session, anonymousOnly);
          if (target.outcome !== 'pending' && target.outcome !== 'verification-required') continue;
          markReadingRecovery(trace, target.recovery, 'resuming');
          try {
            const recovery = target.recovery;
            const outcome =
              'kind' in recovery ? await recovery.resume() : await recovery.resume(check.controller.signal);
            if (!current()) return;
            target.outcome = outcome;
            if (outcome === 'failed') {
              if ('kind' in target.recovery) target.error = target.recovery.failureMessage;
              else {
                const error = appQueryClient.getQueryCache().find({ queryKey: target.recovery.queryKey, exact: true })
                  ?.state?.error;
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
          closeLinuxDoPanel(false, 'authoritative-recovery', true);
          notify(
            hasPage && hasReading
              ? 'linux.do 页面已恢复，阅读记录已同步。'
              : hasReading
                ? 'linux.do 阅读记录已同步。'
                : 'linux.do 验证已通过，页面已恢复。'
          );
          finishLinuxDoVerificationTrace(trace, 'success');
        } else {
          session.phase = 'result';
          publishRecovery();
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
          if (target.outcome !== 'pending' && target.outcome !== 'verification-required') continue;
          target.outcome = 'failed';
          markReadingRecovery(trace, target.recovery, 'failed');
          target.error = `会话交接失败：${errorMessage(error)}`;
          cancelRecoveryTarget(target);
        }
        session.phase = 'result';
        publishRecovery();
        finishLinuxDoVerificationTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
      } finally {
        if (linuxDoActiveCheckRef.current === check) {
          invalidateLinuxDoCheck();
        }
      }
    },
    [
      awaitLinuxDoCookieHandoff,
      awaitLinuxDoWebViewUnmount,
      canOpenLinuxDoPanel,
      checkingRequestIdRef,
      cancelRecoveryTarget,
      closeLinuxDoPanel,
      currentLinuxDoVerificationTrace,
      finishLinuxDoVerificationTrace,
      invalidateLinuxDoCheck,
      getRecoveryScope,
      handoffLinuxDoCookies,
      isLinuxDoSurfaceVisible,
      linuxDoWebViewSessionRef,
      linuxDoWebViewMountTimerRef,
      linuxDoWebViewRef,
      nextLinuxDoWebViewSession,
      notify,
      onLinuxDoSurfaceClosed,
      publishRecovery,
      reconcileAccountStatus,
      setChecking,
      setLinuxDoWebViewError,
      setLoadingLinuxDoPage,
      setMountLinuxDoWebView,
      validateRecoveryTargets,
      recoveryRouteFocused
    ]
  );

  const checkLinuxDoCookie = useCallback(async () => {
    revokeAutomatic('revoked-manual');
    const session = recoverySessionRef.current;
    if (session) return checkRecovery(session);
    if (!canOpenLinuxDoPanel() || !isLinuxDoSurfaceVisible()) return;
    if (linuxDoActiveCheckRef.current !== null) {
      return;
    }
    const check: LinuxDoCheckOwner = {
      kind: 'account',
      requestId: ++checkingRequestIdRef.current,
      generation: linuxDoVerificationGenerationRef.current,
      webViewSession: linuxDoWebViewSessionRef.current
    };
    linuxDoActiveCheckRef.current = check;
    const trace = currentLinuxDoVerificationTrace('manual');
    markDiagnosticStage(trace, 'credential', {
      source: 'linuxdo',
      state: 'started'
    });
    const isCurrentLinuxDoCheck = () => {
      if (!canOpenLinuxDoPanel()) return false;
      if (linuxDoActiveCheckRef.current !== check) {
        return false;
      }
      if (check.requestId !== checkingRequestIdRef.current) {
        return false;
      }
      if (check.webViewSession !== linuxDoWebViewSessionRef.current) {
        return false;
      }
      if (!isLinuxDoSurfaceVisible()) {
        return false;
      }
      if (check.generation !== linuxDoVerificationGenerationRef.current) {
        return false;
      }
      if (linuxDoCloseRef.current.closing.phase === 'closing' || linuxDoVerificationPhaseRef.current === 'idle') {
        return false;
      }
      return true;
    };
    setChecking(true);
    linuxDoVerificationPhaseRef.current = 'checking-clearance';
    setLinuxDoWebViewError('');
    try {
      const websiteOnly = standaloneVerification.current;
      const needsInitialization = !websiteOnly || linuxDoDocumentRef.current.mainSiteEntered;
      if (
        needsInitialization &&
        !(await waitForLinuxDoLoginInitialization(
          () => observedLinuxDoPage(linuxDoDocumentRef.current.observation),
          isCurrentLinuxDoCheck
        ))
      )
        return;
      if (!isCurrentLinuxDoCheck()) return;
      if (needsInitialization) linuxDoInitializationConfirmedRef.current = true;
      check.webViewSession = nextLinuxDoWebViewSession('check');
      if (linuxDoWebViewMountTimerRef.current) {
        clearTimeout(linuxDoWebViewMountTimerRef.current);
        linuxDoWebViewMountTimerRef.current = null;
      }
      linuxDoWebViewRef.current?.stopLoading();
      setMountLinuxDoWebView(false);
      setLoadingLinuxDoPage(false);
      await awaitLinuxDoWebViewUnmount();
      if (!isCurrentLinuxDoCheck()) return;
      await handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      const result = websiteOnly
        ? await reconcileAccountStatus('linuxdo', { publishAnonymous: true })
        : await reconcileAccountStatus('linuxdo');
      if (!isCurrentLinuxDoCheck()) {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
        return;
      }
      if (result.status === 'stale') {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
        return;
      }
      // Committing a changed identity can advance the native epoch. Join that handoff
      // before releasing the Account business barrier, even though the page is already gone.
      await handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      if (result.status === 'unknown') {
        const message = `${websiteOnly ? 'linux.do 主站访问暂时无法确认' : 'linux.do 登录状态暂时无法确认'}：${result.error}`;
        setLinuxDoWebViewError(message);
        notify(message);
        linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
        finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'identity_pending' });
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
          closeLinuxDoPanel(false, 'authoritative-recovery', true);
          notify('linux.do 主站可访问，当前未登录。');
          finishLinuxDoVerificationTrace(trace, 'success', { isLoggedIn: false });
          return;
        }
        const message = 'linux.do 当前为未登录状态，请刷新页面登录后再检测。';
        setLinuxDoWebViewError(message);
        notify(message);
        linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
        finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'login_required' });
        return;
      }
      setLinuxDoWebViewError('');
      closeLinuxDoPanel(false, 'authoritative-recovery', true);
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
      if (linuxDoActiveCheckRef.current === check) {
        const remainsCurrent = isCurrentLinuxDoCheck();
        linuxDoActiveCheckRef.current = null;
        if (remainsCurrent && linuxDoVerificationPhaseRef.current === 'checking-clearance') {
          linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
        }
        if (remainsCurrent) {
          setChecking(false);
        }
      }
    }
  }, [
    canOpenLinuxDoPanel,
    checkRecovery,
    awaitLinuxDoWebViewUnmount,
    handoffLinuxDoCookies,
    checkingRequestIdRef,
    closeLinuxDoPanel,
    currentLinuxDoVerificationTrace,
    finishLinuxDoVerificationTrace,
    isLinuxDoSurfaceVisible,
    linuxDoWebViewSessionRef,
    nextLinuxDoWebViewSession,
    linuxDoWebViewMountTimerRef,
    linuxDoWebViewRef,
    setMountLinuxDoWebView,
    setLoadingLinuxDoPage,
    notify,
    reconcileAccountStatus,
    revokeAutomatic,
    setChecking,
    setLinuxDoWebViewError,
    showLinuxDoVerification,
    updateLinuxDoSession
  ]);
  useCommitRefValue(checkLinuxDoCookieRef, checkLinuxDoCookie);

  const cancelLinuxDoCheckForInactiveApp = useCallback(() => {
    if (linuxDoCloseRef.current.request.phase === 'login-pending') {
      finishDiagnosticTrace(linuxDoCloseRef.current.request.trace, 'canceled', {
        source: 'linuxdo',
        reason: 'canceled',
        state: 'background'
      });
      linuxDoCloseRef.current.request = { phase: 'empty' };
      const trace = linuxDoVerificationTraceRef.current;
      if (trace) finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled' });
      onQueuedLinuxDoLoginCanceledRef.current();
    }
    cancelLinuxDoEgressProbe('background');
    const session = recoverySessionRef.current;
    if (session?.phase === 'checking') {
      ++linuxDoVerificationGenerationRef.current;
      invalidateLinuxDoCheck();
      recoverySessionRef.current = {
        ...session,
        phase: 'result',
        targets: session.targets.map((target) =>
          target.outcome === 'completed'
            ? target
            : {
                ...target,
                outcome: 'failed',
                error: '检测因切到后台而中断；未确认的阅读请求不会重发。'
              }
        )
      };
      recoverySessionRef.current.targets
        .filter((target) => target.outcome !== 'completed')
        .forEach(cancelRecoveryTarget);
      if (isLinuxDoSurfaceVisible()) onLinuxDoSurfaceClosed(interruptedRecoveryClose(session));
      publishRecovery();
      const trace = linuxDoVerificationTraceRef.current;
      if (trace) finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled' });
    }
    if (!isLinuxDoSurfaceVisible() || linuxDoActiveCheckRef.current === null) {
      return;
    }
    invalidateLinuxDoCheck();
    linuxDoVerificationPhaseRef.current = 'awaiting-clearance';
    const trace = linuxDoVerificationTraceRef.current;
    if (trace) {
      finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled' });
    }
  }, [
    cancelLinuxDoEgressProbe,
    cancelRecoveryTarget,
    finishLinuxDoVerificationTrace,
    invalidateLinuxDoCheck,
    isLinuxDoSurfaceVisible,
    onLinuxDoSurfaceClosed,
    publishRecovery
  ]);

  return {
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
