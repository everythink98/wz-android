import { useEffect, useState, type RefObject } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import { linuxDoAfterCheck, sameRecoveryScope, type RecoveryScope } from './verificationRecovery';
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
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { shouldOpenLoginWebViewUrl } from './loginWebViewNavigation';
import { parseLinuxDoWebViewMessage, parseTrustedLinuxDoPathname } from '@/sources/loginWebViewScripts';
import { startCloudflareEgressProbe } from './cloudflareEgressDiagnostics';
import {
  linuxDoSessionCheck,
  waitForLinuxDoLoginInitialization,
  type LinuxDoLoginPage
} from './linuxDoLoginInitialization';
import type { Fetcher } from '@/platform/network/request';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest } from '@/forum/readRecovery';
import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';

import type {
  createLinuxDoOperation,
  LinuxDoCheckOwner,
  LinuxDoDocumentState,
  PostChallengeCheck,
  LinuxDoPanel,
  LinuxDoVerificationEntry,
  PanelOpening
} from './linuxDoOperation';
import { markReadingRecovery, type RecoverySession } from './linuxDoReadRecovery';

type Ref<T> = RefObject<T>;
type AutoCheckReason = NonNullable<DiagnosticFields['autoCheckReason']>;

function isPendingCheck(check: PostChallengeCheck): check is Extract<PostChallengeCheck, { webViewKey: number }> {
  return check.phase !== 'unarmed' && check.phase !== 'consumed';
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

function retireDocumentInstances(doc: LinuxDoDocumentState) {
  if (doc.page) doc.retiredDocumentInstances.add(doc.page.documentInstance);
  if (doc.probe.phase !== 'empty') doc.retiredDocumentInstances.add(doc.probe.documentInstance);
}

export type LinuxDoVerificationPageEvent = Required<Pick<DiagnosticFields, 'verificationPage' | 'verificationAction'>> &
  Partial<Pick<DiagnosticFields, 'status' | 'hasLoadError' | 'isDocumentUrlMatch' | 'reason'>>;

export type LinuxDoForumDocumentEvent = 'navigation' | 'challenge-return';

function interruptedRecoveryClose(panel: LinuxDoPanel) {
  return {
    reason: panel.purpose === 'recovery' ? 'authoritative-recovery' : 'initialization-incomplete'
  } as const;
}

export type LinuxDoRecoveryScope = RecoveryScope;

type VerificationInputs = {
  fetcher: Fetcher;
  getLinuxDoSurfaceGeneration: () => number | undefined;
  canOpenLinuxDoPanel: () => boolean;
  canRecheckPreviousAccount: () => boolean;
  capturePausedVerification?: () => (() => void) | undefined;
  awaitLinuxDoCookieHandoff: () => Promise<void>;
  awaitLinuxDoWebViewUnmount: () => Promise<void>;
  handoffLinuxDoCookies: (parentTraceId?: string) => Promise<void>;
  getRecoveryScope: () => LinuxDoRecoveryScope;
  getReadingRouteKey: () => string | undefined;
  operation: ReturnType<typeof createLinuxDoOperation>;
  changeNodeSeekLoginPanel: (visible: boolean, closeReason?: AuthSurfaceCloseReason) => void;
  closeYaohuoLoginPanel: (reason?: AuthSurfaceCloseReason) => void;
  commitLinuxDoWebViewUserAgent: (userAgent: string) => void;
  linuxDoWebViewRef: Ref<WebView | null>;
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
    options: { publishAnonymous: boolean; signal: AbortSignal }
  ) => Promise<AccountReconcileResult>;
  updateLinuxDoSession: (event: SiteSessionEvent) => void;
  updateNodeSeekSession: (event: SiteSessionEvent) => void;
};

export function useVerificationController(inputs: VerificationInputs) {
  const live = useCommittedRef(inputs);
  const [controller] = useState(() => createController(inputs.operation, () => live.current));
  useEffect(() => controller.dispose, [controller]);
  useEffect(() => controller.checkScope());
  return { ...controller.actions, checking: !!inputs.operation.check };
}

// One controller for the lifetime of the account runtime. Only UI and session
// callbacks follow commits. In-flight work keeps its original operation and page.
function createController(operation: VerificationInputs['operation'], ports: () => VerificationInputs) {
  const { reads } = operation;
  const { cancel: cancelRecoveryTarget, cancelPending: cancelPendingTargets } = reads;
  const recoveryRouteFocused = () => {
    const routeKey = operation.panel.recovery?.routeKey;
    return !routeKey || ports().isRecoveryRouteFocused(routeKey);
  };
  const recordAutoCheckReason = (reason: AutoCheckReason, webViewKey?: number) => {
    const trace = operation.trace;
    if (!trace) return;
    markDiagnosticStage(trace, 'guard', {
      source: 'linuxdo',
      channel: 'webview',
      autoCheckReason: reason,
      ...(webViewKey === undefined ? {} : { webViewKey })
    });
  };

  const revokeAutomatic = (reason: AutoCheckReason) => {
    const automatic = operation.document.automatic;
    if (!isPendingCheck(automatic)) return;
    automatic.phase = 'consumed';
    automatic.waitToken = ++operation.waitToken;
    automatic.expectedPathname = undefined;
    recordAutoCheckReason(reason, automatic.webViewKey);
  };

  const canContinueAfterChallenge = (webViewKey: number, nextPathname: string | null) => {
    if (!nextPathname) return false;
    const doc = operation.document;
    const automatic = doc.automatic;
    if (
      !isPendingCheck(automatic) ||
      automatic.webViewKey !== webViewKey ||
      automatic.generation !== operation.generation ||
      !sameRecoveryScope(automatic.scope, ports().getRecoveryScope())
    )
      return false;
    const page = doc.page;
    if (page) {
      if (page.pathname !== nextPathname) return false;
      return page.hasChallengeMarker === true;
    }
    return Boolean(automatic.expectedPathname && automatic.expectedPathname === nextPathname);
  };

  const continueAfterChallenge = (nextPathname: string) => {
    const automatic = operation.document.automatic;
    if (!isPendingCheck(automatic)) return;
    const alreadyContinuingSamePath = operation.document.page === null && automatic.expectedPathname === nextPathname;
    if (automatic.phase !== 'requested') automatic.phase = 'armed';
    automatic.expectedPathname = nextPathname;
    automatic.waitToken = ++operation.waitToken;
    if (!alreadyContinuingSamePath) recordAutoCheckReason('continued-after-challenge', automatic.webViewKey);
  };

  const cancelLinuxDoEgressProbe = (
    reason: NonNullable<DiagnosticFields['egressCheckpoint']>,
    forgetDocument = true,
    automaticHandling: 'revoke' | 'preserve' = 'revoke',
    revokeReason?: AutoCheckReason
  ) => {
    const current = operation.document.probe;
    if (automaticHandling === 'revoke') {
      revokeAutomatic(revokeReason ?? CHECKPOINT_REVOCATION_REASONS[reason]);
    }
    const trace = operation.trace;
    const snapshot = current.phase === 'empty' ? undefined : current.probe.snapshot();
    const page = operation.document.page;
    if (trace && (reason === 'check' || current.phase === 'active')) {
      markDiagnosticStage(trace, 'guard', {
        source: 'linuxdo',
        surfaceGeneration: ports().getLinuxDoSurfaceGeneration(),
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
      operation.document.retiredDocumentInstances.add(current.documentInstance);
    }
    operation.document.probe =
      forgetDocument || current.phase === 'empty' ? { phase: 'empty' } : { ...current, phase: 'stopped' };
  };

  function dispose() {
    cancelLinuxDoEgressProbe('unmount');
    const session = operation.panel.recovery;
    operation.dispose();
    cancelPendingTargets(session);
    operation.closing.dispose(cancelRecoveryTarget);
    if (operation.trace) {
      finishDiagnosticTrace(operation.trace, 'canceled', {
        source: 'linuxdo',
        reason: 'canceled'
      });
      operation.trace = null;
    }
  }

  const validateRecoveryTargets = (session: RecoverySession) =>
    reads.validate(session, ports().getRecoveryScope, operation.trace);

  const finishLinuxDoVerificationTrace = (
    trace: DiagnosticTrace,
    outcome: DiagnosticOutcome,
    fields: DiagnosticFields = {}
  ) => {
    if (operation.trace !== trace) return;
    finishDiagnosticTrace(trace, outcome, { source: 'linuxdo', ...fields });
    operation.trace = null;
  };

  const finishActiveTrace = (outcome: DiagnosticOutcome, fields: DiagnosticFields = {}) => {
    if (operation.trace) {
      finishLinuxDoVerificationTrace(operation.trace, outcome, fields);
    }
  };

  const startLinuxDoVerificationTrace = (mode: 'open' | 'manual') => {
    const previousTrace = operation.trace;
    if (previousTrace) {
      finishDiagnosticTrace(previousTrace, 'stale', {
        source: 'linuxdo',
        reason: 'superseded'
      });
    }
    const trace = beginDiagnosticTrace('credential', 'check', {
      source: 'linuxdo',
      mode,
      parentTraceId: operation.panel.recovery?.lastCheckTraceId,
      surfaceGeneration: ports().getLinuxDoSurfaceGeneration()
    });
    operation.trace = trace;
    return trace;
  };

  const currentLinuxDoVerificationTrace = (mode: 'open' | 'manual' = 'manual') => {
    return operation.trace || startLinuxDoVerificationTrace(mode);
  };

  const canRecheckSession = (page: LinuxDoLoginPage) => {
    if (!page.hasRenderedSession) return false;
    const current = operation.panel;
    if (current.purpose === 'website') return ports().canRecheckPreviousAccount();
    if (current.purpose !== 'recovery') return false;
    // A dedicated read owns its original scope, not a login ticket.
    const { scope } = current.recovery;
    return scope.identityTrust === 'confirmed' && sameRecoveryScope(scope, ports().getRecoveryScope());
  };

  const readyForSessionCheck = (page: LinuxDoLoginPage | null) => linuxDoSessionCheck(page, canRecheckSession) !== null;

  const tryLinuxDoPostChallengeCheck = () => {
    const automatic = operation.document.automatic;
    const page = operation.document.page;
    const probe = operation.document.probe;
    if ((automatic.phase !== 'armed' && automatic.phase !== 'requested') || !page) return;
    if (!sameRecoveryScope(automatic.scope, ports().getRecoveryScope())) return revokeAutomatic('revoked-scope');
    const isEntryValid = (webViewKey: number, generation: number) =>
      webViewKey === operation.key &&
      generation === operation.generation &&
      ports().isLinuxDoSurfaceVisible() &&
      ports().canOpenLinuxDoPanel() &&
      operation.check === null &&
      (!operation.panel.recovery || operation.panel.recovery.phase === 'web');
    if (!isEntryValid(automatic.webViewKey, automatic.generation)) return revokeAutomatic('skipped-stale-callback');
    if (!readyForSessionCheck(page)) return;
    if (!recoveryRouteFocused()) return recordAutoCheckReason('skipped-unfocused', automatic.webViewKey);
    if (probe.phase === 'stopped') return recordAutoCheckReason('skipped-probe-stopped', automatic.webViewKey);
    if (probe.phase === 'active' && probe.documentInstance !== page.documentInstance) return;
    if (automatic.phase === 'requested') {
      automatic.phase = 'consumed';
      void checkLinuxDoCookie();
      return;
    }
    const waitToken = ++operation.waitToken;
    const expectedProbe = probe.phase === 'active' ? probe.probe : null;
    const expectedDocumentInstance = page.documentInstance;
    const { webViewKey: expectedWebViewKey, generation: expectedGeneration, scope: expectedScope } = automatic;
    automatic.waitToken = waitToken;
    automatic.phase = 'waiting';
    if (expectedProbe) recordAutoCheckReason('waiting-probe', expectedWebViewKey);
    // A diagnostic failure or timeout is still a completion, never a business verdict.
    void (expectedProbe?.settled || Promise.resolve()).then(() => {
      const currentDoc = operation.document;
      const currentProbe = currentDoc.probe;
      const currentPage = currentDoc.page;
      if (currentDoc.automatic !== automatic || automatic.phase !== 'waiting' || automatic.waitToken !== waitToken) {
        return recordAutoCheckReason('skipped-stale-callback', expectedWebViewKey);
      }
      if (!sameRecoveryScope(expectedScope, ports().getRecoveryScope())) return revokeAutomatic('revoked-scope');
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
      if (!focused || !readyForSessionCheck(currentPage)) {
        automatic.phase = 'armed';
        automatic.waitToken = ++operation.waitToken;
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
      void checkLinuxDoCookie();
    });
  };

  const observeLinuxDoForumDocument = (webViewKey: number, event: LinuxDoForumDocumentEvent) => {
    if (webViewKey !== operation.key || !ports().isLinuxDoSurfaceVisible() || !ports().canOpenLinuxDoPanel()) return;
    operation.document.mainSiteEntered = true;
    if (
      event !== 'challenge-return' ||
      (operation.document.automatic.phase !== 'unarmed' && operation.document.automatic.webViewKey === webViewKey) ||
      operation.check !== null ||
      (operation.panel.recovery && operation.panel.recovery.phase !== 'web')
    )
      return;
    operation.document.automatic = {
      webViewKey,
      generation: operation.generation,
      scope: ports().getRecoveryScope(),
      phase: 'armed',
      waitToken: ++operation.waitToken
    };
    recordAutoCheckReason('armed', webViewKey);
    tryLinuxDoPostChallengeCheck();
  };

  const recordLinuxDoVerificationPageEvent = (event: LinuxDoVerificationPageEvent, webViewKey: number) => {
    if (!ports().isLinuxDoSurfaceVisible() && !operation.panel.recovery) return;
    const isCurrent = webViewKey === operation.key;
    const trace = isCurrent ? currentLinuxDoVerificationTrace('open') : operation.trace;
    if (!trace) return;
    markDiagnosticStage(trace, isCurrent ? 'transport' : 'guard', {
      ...event,
      source: 'linuxdo',
      channel: 'webview',
      webViewKey,
      isCurrent,
      surfaceGeneration: ports().getLinuxDoSurfaceGeneration()
    });
  };

  const replaceBrowser = (reason: 'check' | 'close' | 'refresh' | 'open') => {
    cancelLinuxDoEgressProbe(reason === 'open' ? 'refresh' : reason);
    const key = operation.replaceDocument(reason);
    ports().linuxDoWebViewRef.current?.stopLoading();
    return key;
  };
  const retireLinuxDoWebViewForClear = () => replaceBrowser('refresh');

  const setLoadingLinuxDoPageForSession = (value: boolean, webViewKey?: number) => {
    if (webViewKey !== undefined && webViewKey !== operation.key) {
      return;
    }
    // Android emits loading starts for same-document history updates too.
    operation.setLoading(value);
    const trace = operation.trace;
    if (!value && trace) {
      markDiagnosticStage(trace, 'transport', { source: 'linuxdo', channel: 'webview', state: 'ready' });
    }
  };

  const beginLinuxDoDocumentNavigation = (webViewKey: number, nextUrl?: string) => {
    // A network change can retire the document while opening a new panel is blocked in the background.
    if (webViewKey !== operation.key || !ports().isLinuxDoSurfaceVisible()) return;
    const doc = operation.document;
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
    operation.document.initializationConfirmed = false;
    if (operation.check !== null) {
      operation.endCheck();
      finishActiveTrace('canceled', { reason: 'stale' });
    }
  };

  const setLinuxDoWebViewErrorForSession = (
    value: string,
    webViewKey: number,
    credentialAttempt = 0,
    recoverableHttpStatus?: 429
  ) => {
    if (webViewKey !== operation.key) return;
    if (recoverableHttpStatus === 429) {
      // A rate-limit response is not proof of a challenge or a terminal
      // document failure. Await the normal document and identity checks.
      operation.setError(value);
      return;
    }
    if (value) cancelLinuxDoEgressProbe('webview-error', false);
    operation.setError(value);
    if (value && operation.document.terminalFailure) {
      return;
    }
    const trace =
      operation.trace || (value && ports().isLinuxDoSurfaceVisible() ? currentLinuxDoVerificationTrace('open') : null);
    if (value) {
      operation.document.terminalFailure = true;
      const reason: LoginWebViewFailureReason = value.includes('已停止')
        ? 'renderer_gone'
        : value.includes('超时')
          ? 'timeout'
          : 'network_error';
      if (trace) {
        markDiagnosticStage(trace, 'transport', { source: 'linuxdo', channel: 'webview', state: 'failure', reason });
        finishLinuxDoVerificationTrace(trace, 'failure', { reason });
      }
      ports().onLoginWebViewFailure('linuxdo', credentialAttempt, reason);
    }
  };

  const openLinuxDoDocument = (from: 'web' | 'result', verificationEntry?: LinuxDoVerificationEntry) => {
    if (!ports().canOpenLinuxDoPanel() || operation.closing.isClosing()) return;
    const session = operation.panel.recovery;
    const decision = operation.prepareDocument(from, ports().getRecoveryScope, operation.trace, verificationEntry);
    if (decision === 'skip') return;
    if (decision === 'expired') {
      replaceBrowser('refresh');
      void ports()
        .awaitLinuxDoWebViewUnmount()
        .then(() => {
          if (operation.panel.recovery === session && ports().isLinuxDoSurfaceVisible())
            ports().onLinuxDoSurfaceClosed(interruptedRecoveryClose(operation.panel));
        });
      return;
    }
    if (from === 'result') {
      ports().onBeforeLinuxDoSurfaceOpened();
      ports().onLinuxDoSurfaceOpened({ accountBarrier: operation.panel.purpose !== 'recovery' });
    }
    const trace =
      operation.trace || (ports().isLinuxDoSurfaceVisible() ? currentLinuxDoVerificationTrace('open') : null);
    if (trace) {
      markDiagnosticStage(trace, 'transport', {
        source: 'linuxdo',
        channel: 'webview',
        state: 'reset'
      });
    }
    const key = replaceBrowser('open');
    // Wait for the old native window to detach and for the cookie handoff,
    // even if React commits the unmount after preparation has finished.
    void Promise.all([ports().awaitLinuxDoWebViewUnmount(), ports().prepareLinuxDoCookieResponseBarrier()]).then(
      () => {
        if (ports().isLinuxDoSurfaceVisible()) operation.prepared(key);
      },
      () => operation.prepared(key, '登录会话交接未完成，请点击刷新页面重试。')
    );
  };

  const resetLinuxDoWebView = (entry?: LinuxDoVerificationEntry) => openLinuxDoDocument('web', entry);
  const retryLinuxDoRecovery = (entry?: LinuxDoVerificationEntry) => openLinuxDoDocument('result', entry);

  const closeLinuxDoPanel = (
    cancelCurrentRecovery = true,
    reason: AuthSurfaceCloseReason = 'close-button',
    handoff?: { keepTicket: boolean }
  ) => {
    const session = operation.panel.recovery;
    if (!ports().isLinuxDoSurfaceVisible() && !session && !operation.closing.isClosing()) return;
    const userDismissed = reason === 'close-button' || reason === 'hardware-back';
    const cancelOnClose = userDismissed ? reads.dismiss : cancelRecoveryTarget;
    const page = operation.document.page;
    // The page permits cookie handoff; Account still confirms identity after unmount.
    const initializedDocument = linuxDoSessionCheck(page) === 'initialized';
    const websiteOnly = operation.panel.purpose === 'website';
    const needsInitialization =
      (!websiteOnly || operation.document.mainSiteEntered) &&
      !operation.document.initializationConfirmed &&
      !initializedDocument;
    const recheckPrevious = needsInitialization && websiteOnly && userDismissed && ports().canRecheckPreviousAccount();
    if (needsInitialization && !recheckPrevious && reason !== 'authoritative-recovery' && reason !== 'source-disabled')
      reason = 'initialization-incomplete';
    cancelLinuxDoEgressProbe('close');
    if (session && cancelCurrentRecovery) {
      if (cancelPendingTargets(session, cancelOnClose)) ports().notify('本次阅读同步已停止，未确认的请求不会重发。');
    }
    if (!operation.closing.isClosing()) operation.close();
    if (cancelCurrentRecovery && operation.closing.cancel(cancelOnClose, reason) && !handoff) {
      ports().onQueuedLinuxDoLoginCanceled();
    }
    const trace = operation.trace;
    if (trace) {
      markDiagnosticStage(trace, 'apply', {
        source: 'linuxdo',
        state: 'linuxdo-panel-closed'
      });
      if (reason !== 'authoritative-recovery') {
        finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled', closeReason: reason });
      }
    }
    if (operation.closing.isClosing()) return;
    const wasVisible = ports().isLinuxDoSurfaceVisible();
    const completeClose = operation.closing.begin();
    try {
      replaceBrowser('close');
    } finally {
      if (wasVisible)
        ports().onLinuxDoSurfaceClosed({
          reason,
          ...(handoff && { handoff }),
          ...(recheckPrevious && { recheckPrevious: true })
        });
      completeClose(wasVisible && !session?.routeKey, {
        visible: ports().isLinuxDoSurfaceVisible,
        openLogin: (websiteOnly) => changeLinuxDoPanel(true, websiteOnly),
        loginCanceled: () => ports().onQueuedLinuxDoLoginCanceled(),
        isCurrent: reads.isCurrent,
        verification: () => showLinuxDoVerification
      });
    }
  };
  // Reconsider a blocked timing report on the same commits as the current panel.
  // Keep it separate from interactive reads until its original visit can present it.
  function checkScope() {
    const pending = operation.snapshot().pendingReading;
    if (pending) {
      if (!pending.isCurrent()) operation.setPendingReading(null);
      else if (pending.isExpired?.()) {
        operation.setPendingReading(null);
        pending.cancel();
      } else {
        const key = ports().getReadingRouteKey();
        if (key && ports().canOpenLinuxDoPanel()) {
          operation.setPendingReading(null);
          void showLinuxDoVerification('阅读记录同步需要完成 Cloudflare 验证', pending, key);
        }
      }
    }
    const session = operation.panel.recovery;
    if (!session) return;
    const scope = ports().getRecoveryScope();
    // The source lifecycle releases the entire group together when disabled.
    if (scope.sourceEnabled && !sameRecoveryScope(session.scope, scope)) closeLinuxDoPanel(true, 'navigation-away');
  }

  const showNodeSeekVerification = (message = 'NodeSeek 需要完成 Cloudflare 验证') => {
    closeLinuxDoPanel(true, 'switch-surface');
    ports().changeNodeSeekLoginPanel(true);
    ports().closeYaohuoLoginPanel('switch-surface');
    ports().updateNodeSeekSession({ type: 'verification-required', message });
    ports().notify(message);
    return true;
  };

  const openLinuxDoPanel = (next: PanelOpening) => {
    const trace = currentLinuxDoVerificationTrace('open');
    if (!ports().canOpenLinuxDoPanel()) {
      markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'disabled' });
      finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'source_disabled' });
      return false;
    }
    if (next.purpose !== 'recovery' && operation.closing.queueLogin(next.purpose === 'website', cancelRecoveryTarget)) {
      markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'queued' });
      return true;
    }
    ports().onBeforeLinuxDoSurfaceOpened();
    markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'open' });
    const accountBarrier = next.purpose !== 'recovery';
    const takingOverDedicatedRecovery = accountBarrier && operation.panel.purpose === 'recovery';
    cancelPendingTargets(operation.panel.recovery);
    operation.open(next);
    if (!ports().isLinuxDoSurfaceVisible() || takingOverDedicatedRecovery)
      ports().onLinuxDoSurfaceOpened({ accountBarrier });
    resetLinuxDoWebView();
    return true;
  };
  const changeLinuxDoPanel = (visible: boolean, websiteOnly = false) => {
    if (visible) return openLinuxDoPanel({ purpose: websiteOnly ? 'website' : 'login' });
    closeLinuxDoPanel();
    return true;
  };

  const showLinuxDoVerification = async (
    message = 'linux.do 需要完成 Cloudflare 验证',
    request?: LinuxDoVerificationRequest,
    routeKey?: string
  ) => {
    const website = request && !('resume' in request) ? request : undefined;
    const recovery = request && 'resume' in request ? request : undefined;
    if (website && !website.isCurrent()) return false;
    if (!ports().canOpenLinuxDoPanel()) {
      if (website || (recovery && 'explicit' in recovery && recovery.explicit && recovery.isCurrent()))
        ports().notify('暂时无法打开网站验证，请稍后重试。');
      if (recovery?.cancel && !operation.panel.recovery?.targets.some((target) => target.recovery === recovery))
        cancelRecoveryTarget({ recovery });
      return false;
    }
    const previous = operation.panel.recovery;
    if (
      !recovery &&
      (previous || ports().isLinuxDoSurfaceVisible()) &&
      (!previous?.routeKey || (website && previous.routeKey === routeKey))
    )
      return true;
    const target = recovery && reads.admit(recovery, ports().notify);
    if (recovery && !target) return false;
    if (target) {
      const joined = operation.join(target, routeKey);
      if (joined === 'added') markReadingRecovery(currentLinuxDoVerificationTrace('open'), target.recovery, 'paused');
      if (joined) return true;
    }
    if (previous?.routeKey && previous.routeKey !== routeKey) closeLinuxDoPanel(true, 'navigation-away');
    const queued = operation.closing.queueVerification(
      message,
      request,
      routeKey,
      cancelRecoveryTarget,
      ports().onQueuedLinuxDoLoginCanceled
    );
    if (queued) return queued;
    let next: PanelOpening = { purpose: website ? 'website' : 'login' };
    if (target) {
      markReadingRecovery(startLinuxDoVerificationTrace('open'), target.recovery, 'paused');
      const opening = operation.startRecovery(
        target,
        ports().getRecoveryScope(),
        routeKey,
        ports().isLinuxDoSurfaceVisible()
      );
      if (!opening) return true;
      next = opening;
    }
    ports().changeNodeSeekLoginPanel(false, 'switch-surface');
    ports().closeYaohuoLoginPanel('switch-surface');
    if (!openLinuxDoPanel(next)) return false;
    if (!request) {
      ports().updateLinuxDoSession({ type: 'verification-started' });
    }
    ports().notify(message);
    return true;
  };

  const handleLinuxDoMessage = (event: WebViewMessageEvent, webViewKey?: number) => {
    if (webViewKey !== undefined && webViewKey !== operation.key) {
      const trace = operation.trace;
      if (trace) {
        markDiagnosticStage(trace, 'guard', {
          source: 'linuxdo',
          isCurrent: false,
          reason: 'stale'
        });
      }
      return;
    }
    if (!ports().isLinuxDoSurfaceVisible()) {
      return;
    }
    if (!shouldOpenLoginWebViewUrl(event.nativeEvent.url, ['linux.do'])) {
      return;
    }
    try {
      const data = JSON.parse(event.nativeEvent.data) as Record<string, unknown>;
      const isEgressDocument =
        ports().canOpenLinuxDoPanel() &&
        webViewKey !== undefined &&
        /^https:\/\/linux\.do(?:\/|$)/.test(event.nativeEvent.url);
      const currentDocState = operation.document;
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
      if (message?.document && /^\/challenge\/?$/.test(message.document.pathname)) return;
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
      const trace = operation.trace;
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
          ports().commitLinuxDoWebViewUserAgent(userAgent);
        }
        const webView = ports().linuxDoWebViewRef.current;
        if (webView && !parsedDocument && trace) {
          markDiagnosticStage(trace, 'guard', { source: 'linuxdo', channel: 'webview', reason: 'invalid_response' });
        }
        if (parsedDocument && webViewKey !== undefined) {
          const currentDoc = operation.document;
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
            operation.document.probe = {
              phase: 'active',
              documentKey: parsedDocument.documentKey,
              documentInstance: parsedDocument.documentInstance,
              documentClock: parsedDocument.documentClock,
              probe: startCloudflareEgressProbe({
                fetcher: ports().fetcher,
                userAgent,
                documentKey: parsedDocument.documentKey,
                parentTraceId: parentTrace.traceId,
                probeId: `${parentTrace.traceId}-egress-${++operation.probeSequence}`,
                injectJavaScript: (script) => webView.injectJavaScript(script)
              })
            };
          }
          operation.document.mainSiteEntered = true;
          operation.document.page = {
            ...parsedDocument,
            ...message.state,
            at: Date.now()
          };
          tryLinuxDoPostChallengeCheck();
        }
      }
    } catch {
      const trace = operation.trace;
      if (trace) {
        markDiagnosticStage(trace, 'parse', {
          source: 'linuxdo',
          messageRecognized: false,
          reason: 'invalid_response'
        });
      }
      // Ignore unrelated messages from the page.
    }
  };

  const unmountDocumentForCheck = async (check: LinuxDoCheckOwner, current: () => boolean, websiteOnly = false) => {
    const needsInitialization = !websiteOnly || operation.document.mainSiteEntered;
    if (
      needsInitialization &&
      !(await waitForLinuxDoLoginInitialization(() => operation.document.page, current, canRecheckSession))
    )
      return false;
    if (!current()) return false;
    if (needsInitialization) operation.document.initializationConfirmed = true;
    operation.handoff(check);
    replaceBrowser('check');
    if (check.kind === 'recovery') validateRecoveryTargets(check.session);
    await ports().awaitLinuxDoWebViewUnmount();
    return true;
  };

  const checkRecovery = async (check: Extract<LinuxDoCheckOwner, { kind: 'recovery' }>, trace: DiagnosticTrace) => {
    const { session } = check;
    const current = () =>
      operation.owns(check) &&
      (session.phase === 'web' || session.phase === 'checking') &&
      sameRecoveryScope(session.scope, ports().getRecoveryScope()) &&
      (session.phase === 'checking' || ports().isLinuxDoSurfaceVisible()) &&
      ports().canOpenLinuxDoPanel();
    session.lastCheckTraceId = trace.traceId;
    try {
      if (!(await unmountDocumentForCheck(check, current)) || !current()) return;
      let anonymousOnly = false;
      if (operation.panel.purpose !== 'recovery') {
        await ports().handoffLinuxDoCookies(trace.traceId);
        if (!current()) return;
        const result = await ports().reconcileAccountStatus('linuxdo', {
          publishAnonymous: true,
          signal: check.controller.signal
        });
        if (!operation.owns(check)) return;
        if (result.status === 'stale' || result.status === 'unknown') {
          if (result.status === 'unknown' && result.errorInfo?.reason !== 'account_handoff_storage')
            throw new Error(result.error);
          validateRecoveryTargets(session);
          reads.interrupt(
            session,
            result.status === 'stale' ? '账号核对已中断，请重新验证。' : result.error,
            'verification-required',
            trace
          );
          if (result.status === 'stale') finishLinuxDoVerificationTrace(trace, 'canceled', { reason: 'canceled' });
          else finishLinuxDoVerificationTrace(trace, 'failure', { reason: 'storage_error' });
          return;
        }
        const decision = linuxDoAfterCheck(result.status, session.scope, ports().getRecoveryScope());
        if (decision === 'stale') {
          closeLinuxDoPanel(true, 'authoritative-recovery');
          finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
          return;
        }
        if (!current()) return;
        anonymousOnly = decision === 'public';
      }
      ports().onLinuxDoSurfaceClosed({
        reason: 'authoritative-recovery',
        parentTraceId: trace.traceId
      });
      await ports().awaitLinuxDoCookieHandoff();
      if (!current()) return;
      markDiagnosticStage(trace, 'apply', { source: 'linuxdo', state: 'resuming-read' });
      const status = await operation.resume(check, trace, current, ports().getRecoveryScope, anonymousOnly);
      if (!status || !current()) return;
      const { completed, hasPage, hasReading, blocked } = status;
      if (completed) {
        closeLinuxDoPanel(false, 'authoritative-recovery');
        ports().notify(
          hasPage && hasReading
            ? 'linux.do 页面已恢复，阅读记录已同步。'
            : hasReading
              ? 'linux.do 阅读记录已同步。'
              : 'linux.do 验证已通过，页面已恢复。'
        );
        finishLinuxDoVerificationTrace(trace, 'success');
      } else {
        finishLinuxDoVerificationTrace(trace, blocked ? 'blocked' : 'failure', {
          reason: blocked ? 'verification_required' : 'refresh_failed'
        });
      }
    } catch (error) {
      if (!current()) return;
      if (session.phase === 'web') {
        operation.setError(errorMessage(error));
        finishLinuxDoVerificationTrace(trace, 'blocked', { reason: 'identity_pending' });
        return;
      }
      reads.interrupt(session, `会话交接失败：${errorMessage(error)}`, 'failed', trace);
      finishLinuxDoVerificationTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    }
  };

  const checkLinuxDoCookie = async () => {
    const session = operation.panel.recovery;
    if (operation.check || !ports().canOpenLinuxDoPanel()) return;
    if (session ? session.phase !== 'web' || !recoveryRouteFocused() : !ports().isLinuxDoSurfaceVisible()) return;
    const { automatic, page } = operation.document;
    // An early tap requests a check on the same CDK return. It must not spend
    // the cookie handoff deadline loading the page or consume the later signal.
    if (isPendingCheck(automatic) && !readyForSessionCheck(page)) {
      automatic.phase = 'requested';
      ports().notify(
        page?.hasChallengeMarker ? '请完成网页验证，完成后会自动检测。' : '正在等待主站就绪，随后会自动检测。'
      );
      return;
    }
    revokeAutomatic('revoked-manual');
    const check = operation.startCheck(ports().capturePausedVerification?.());
    const trace = currentLinuxDoVerificationTrace('manual');
    operation.setError('');
    const isCurrentLinuxDoCheck = () =>
      operation.owns(check) &&
      ports().canOpenLinuxDoPanel() &&
      ports().isLinuxDoSurfaceVisible() &&
      !operation.closing.isClosing();
    try {
      if (check.kind === 'recovery') {
        await checkRecovery(check, trace);
        return;
      }
      markDiagnosticStage(trace, 'credential', { source: 'linuxdo', state: 'started' });
      const websiteOnly = operation.panel.purpose === 'website';
      if (!(await unmountDocumentForCheck(check, isCurrentLinuxDoCheck, websiteOnly)) || !isCurrentLinuxDoCheck())
        return;
      await ports().handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      const result = await ports().reconcileAccountStatus('linuxdo', {
        publishAnonymous: websiteOnly,
        signal: check.controller.signal
      });
      if (!isCurrentLinuxDoCheck() || result.status === 'stale') {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
        return;
      }
      // Committing a changed identity can advance the native epoch. Join that handoff
      // before releasing the Account business barrier, even though the page is already gone.
      await ports().handoffLinuxDoCookies(trace.traceId);
      if (!isCurrentLinuxDoCheck()) return;
      const blockCheck = (message: string, reason: 'identity_pending' | 'login_required') => {
        operation.setError(message);
        ports().notify(message);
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
          ports().notify('linux.do 主站可访问，当前未登录。');
          finishLinuxDoVerificationTrace(trace, 'success', { isLoggedIn: false });
          return;
        }
        blockCheck('linux.do 当前为未登录状态，请刷新页面登录后再检测。', 'login_required');
        return;
      }
      operation.setError('');
      if (result.status === 'same' && !result.partial) check.finishPausedVerification?.();
      closeLinuxDoPanel(false, 'authoritative-recovery');
      ports().notify('linux.do 登录身份已确认。');
      finishLinuxDoVerificationTrace(trace, 'success', {
        hasCredential: true,
        isLoggedIn: true
      });
    } catch (error) {
      if (isCurrentLinuxDoCheck()) {
        operation.setError(`${errorMessage(error)}。请稍后检测或刷新页面。`);
        ports().notify(errorMessage(error));
        finishLinuxDoVerificationTrace(trace, 'failure', {
          reason: normalizeDiagnosticReason(error)
        });
      } else {
        finishLinuxDoVerificationTrace(trace, 'stale', { reason: 'stale' });
      }
    } finally {
      if (operation.check === check) operation.endCheck();
    }
  };

  const cancelLinuxDoCheckForInactiveApp = () => {
    if (operation.closing.cancelBackgroundLogin()) {
      finishActiveTrace('canceled', { reason: 'canceled' });
      ports().onQueuedLinuxDoLoginCanceled();
    }
    cancelLinuxDoEgressProbe('background');
    const session = operation.panel.recovery;
    if (session?.phase === 'checking') {
      operation.endCheck(true);
      if (ports().isLinuxDoSurfaceVisible()) ports().onLinuxDoSurfaceClosed(interruptedRecoveryClose(operation.panel));
      finishActiveTrace('canceled', { reason: 'canceled' });
    }
    if (!ports().isLinuxDoSurfaceVisible() || operation.check === null) return;
    operation.endCheck();
    finishActiveTrace('canceled', { reason: 'canceled' });
  };

  return {
    dispose,
    checkScope,
    actions: {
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
    }
  };
}
