import type { LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';
import type { AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useState, useSyncExternalStore } from 'react';
import type { startCloudflareEgressProbe } from './cloudflareEgressDiagnostics';
import type { LinuxDoLoginPage } from './linuxDoLoginInitialization';
import { createLinuxDoCloseHandoff } from './linuxDoCloseHandoff';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { RecoveryScope } from './verificationRecovery';
import {
  createLinuxDoReadRecovery,
  recoveryResults,
  recoveryStatus,
  type RecoveryResult,
  type RecoverySession,
  type RecoveryTarget
} from './linuxDoReadRecovery';

export type LinuxDoVerificationEntry = 'cdk' | 'main';

export type LinuxDoRecoveryPanel = {
  verificationEntry?: LinuxDoVerificationEntry;
  phase: 'idle' | RecoverySession['phase'];
  dedicated: boolean;
  openingGeneration?: number;
  routeKey?: string;
  results: RecoveryResult[];
};

// A read attached to an existing panel keeps that panel's document and account handoff.
export type PanelOpening =
  { purpose: 'login' | 'website'; recovery?: RecoverySession } | { purpose: 'recovery'; recovery: RecoverySession };

export type LinuxDoPanel =
  | { purpose: 'closed'; openingGeneration?: never; recovery?: never; ticket?: never }
  | (PanelOpening & {
      openingGeneration: number;
      verificationEntry?: LinuxDoVerificationEntry;
      ticket: AuthSurfaceTicket | undefined;
    });

export type LinuxDoCheckOwner = {
  webViewSession: number;
  controller: AbortController;
  finishPausedVerification?: () => void;
} & ({ kind: 'account' } | { kind: 'recovery'; session: RecoverySession });

type PostChallengePhase = 'armed' | 'requested' | 'waiting' | 'consumed';

export type PostChallengeCheck =
  | { phase: 'unarmed' }
  | {
      phase: PostChallengePhase;
      webViewKey: number;
      generation: number;
      scope: RecoveryScope;
      expectedPathname?: string;
      waitToken: number;
    };

type ObservedLinuxDoPage = LinuxDoLoginPage & {
  documentInstance: string;
  documentClock: number;
  pathname: string;
  at: number;
};

export type LinuxDoDocumentState = {
  initializationConfirmed: boolean;
  terminalFailure: boolean;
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

type BrowserState = {
  key: number;
  phase: 'detached' | 'preparing' | 'loading' | 'ready';
  error: string;
};

function newDocument(handoff?: LinuxDoDocumentState): LinuxDoDocumentState {
  return {
    mainSiteEntered: handoff?.mainSiteEntered ?? false,
    initializationConfirmed: handoff?.initializationConfirmed ?? false,
    terminalFailure: false,
    automatic: { phase: 'unarmed' },
    page: null,
    probe: { phase: 'empty' },
    retiredDocumentInstances: new Set()
  };
}

// An open surface can acquire more work without replacing its document. A check
// belongs to that opening and to the particular set of reads it started with.
export function createLinuxDoOperation(client: QueryClient) {
  let panel: LinuxDoPanel = { purpose: 'closed' };
  const reads = createLinuxDoReadRecovery(client);
  let generation = 0;
  let check: LinuxDoCheckOwner | null = null;

  function view(): LinuxDoRecoveryPanel {
    const session = panel.recovery;
    return {
      phase: session?.phase ?? 'idle',
      dedicated: panel.purpose === 'website' || panel.purpose === 'recovery',
      verificationEntry: panel.purpose === 'closed' ? undefined : panel.verificationEntry,
      openingGeneration: panel.openingGeneration,
      routeKey: session?.routeKey,
      results: recoveryResults(session)
    };
  }
  let document = newDocument();
  const initial: BrowserState = { key: 0, phase: 'detached', error: '' };
  let snapshot = { browser: initial, recoveryPanel: view(), pendingReading: null as LinuxDoReadingRecovery | null };
  const listeners = new Set<() => void>();

  function publish(change: Partial<typeof snapshot> = { recoveryPanel: view() }) {
    snapshot = { ...snapshot, ...change };
    listeners.forEach((notify) => notify());
  }

  // Replacing the document invalidates every pending mount, callback and page
  // observation. Only the account check retains the prior initialization result.
  function replaceDocument(reason: 'check' | 'close' | 'refresh' | 'open') {
    document = newDocument(reason === 'check' ? document : undefined);
    const key = snapshot.browser.key + 1;
    if (reason === 'check' && check) check.webViewSession = key;
    publish({ browser: { key, phase: reason === 'open' ? 'preparing' : 'detached', error: '' } });
    return key;
  }

  function replace(next: LinuxDoPanel, disposing = false) {
    const previous = check;
    generation++;
    panel = next;
    check = null;
    if (!disposing) publish();
    previous?.controller.abort();
  }

  function endCheck(background = false) {
    if (!check) return;
    const previous = check;
    check = null;
    if (previous.kind === 'recovery' && previous.session === panel.recovery && previous.session.phase === 'checking') {
      const session = previous.session;
      session.phase = 'result';
      if (background) {
        generation++;
        reads.interrupt(session, '检测因切到后台而中断；未确认的阅读请求不会重发。', 'failed', null);
      }
    }
    publish();
    previous.controller.abort();
  }

  function prepareDocument(
    from: 'web' | 'result',
    scope: () => RecoveryScope,
    trace: DiagnosticTrace | null,
    entry?: LinuxDoVerificationEntry
  ) {
    const session = panel.recovery;
    if ((session?.phase ?? 'web') !== from || (entry && (check || panel.purpose === 'closed'))) return 'skip';
    endCheck();
    if (session) {
      const eligible = reads.validate(session, scope, trace);
      if (session !== panel.recovery) return 'skip';
      if (!eligible) {
        session.phase = 'result';
        publish();
        return from === 'result' ? 'skip' : 'expired';
      }
      session.phase = 'web';
    }
    if (entry && panel.purpose !== 'closed') panel.verificationEntry = entry;
    if (entry || from === 'result') publish();
    return 'ready';
  }

  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    snapshot: () => snapshot,
    setPendingReading(pendingReading: LinuxDoReadingRecovery | null) {
      if (snapshot.pendingReading === pendingReading) return;
      publish({ pendingReading });
    },
    closing: createLinuxDoCloseHandoff(),
    trace: null as DiagnosticTrace | null,
    probeSequence: 0,
    waitToken: 0,
    get document() {
      return document;
    },
    get key() {
      return snapshot.browser.key;
    },
    replaceDocument,
    prepared(key: number, error?: string) {
      if (key !== snapshot.browser.key || snapshot.browser.phase !== 'preparing') return;
      publish({ browser: { key, phase: error ? 'detached' : 'loading', error: error ?? '' } });
    },
    setLoading(loading: boolean) {
      const browser = snapshot.browser;
      if (browser.phase !== 'loading' && browser.phase !== 'ready') return;
      if (loading !== (browser.phase === 'loading'))
        publish({ browser: { ...browser, phase: loading ? 'loading' : 'ready' } });
    },
    setError(error: string) {
      if (error !== snapshot.browser.error) publish({ browser: { ...snapshot.browser, error } });
    },
    reads,
    get panel() {
      return panel;
    },
    get generation() {
      return generation;
    },
    get check() {
      return check;
    },
    open(next: PanelOpening, ticket: AuthSurfaceTicket | undefined) {
      replace({ ...next, ticket, openingGeneration: generation + 1 });
    },
    close() {
      replace({ purpose: 'closed' });
    },
    dispose() {
      replace({ purpose: 'closed' }, true);
      document = newDocument();
      snapshot = {
        browser: { ...initial, key: snapshot.browser.key + 1 },
        recoveryPanel: view(),
        pendingReading: null
      };
    },
    startRecovery(
      target: RecoveryTarget,
      scope: RecoveryScope,
      routeKey: string | undefined,
      visible: boolean
    ): PanelOpening | undefined {
      const attach = visible && panel.purpose !== 'closed' ? panel : undefined;
      const session: RecoverySession = {
        scope,
        phase: 'web',
        routeKey: attach ? undefined : routeKey,
        targets: [target]
      };
      if (!attach) return { purpose: 'recovery', recovery: session };
      replace({ ...attach, recovery: session });
    },
    join(target: RecoveryTarget, routeKey: string | undefined) {
      const session = panel.recovery;
      if (!session || (session.routeKey && session.routeKey !== routeKey)) return;
      const index = session.targets.findIndex((t) => t.id === target.id);
      if (index < 0) session.targets.push(target);
      else {
        const old = session.targets[index];
        if ('kind' in target.recovery || old.recovery.isCurrent()) return 'existing';
        session.targets[index] = target;
        reads.cancel(old);
      }
      publish();
      return index < 0 ? 'added' : 'replaced';
    },
    startCheck(finishPausedVerification?: () => void) {
      const scope = {
        webViewSession: snapshot.browser.key,
        finishPausedVerification,
        controller: new AbortController()
      };
      check = panel.recovery ? { ...scope, kind: 'recovery', session: panel.recovery } : { ...scope, kind: 'account' };
      publish();
      return check;
    },
    owns(candidate: LinuxDoCheckOwner) {
      return check === candidate && candidate.webViewSession === snapshot.browser.key;
    },
    handoff(active: LinuxDoCheckOwner) {
      if (active !== check || active.kind !== 'recovery') return;
      active.session.phase = 'checking';
      publish();
    },
    endCheck,
    prepareDocument,
    async resume(
      active: Extract<LinuxDoCheckOwner, { kind: 'recovery' }>,
      trace: DiagnosticTrace,
      current: () => boolean,
      scope: () => RecoveryScope,
      anonymousOnly: boolean
    ) {
      if (!current()) return;
      await reads.resume(active.session, active.controller.signal, trace, current, scope, anonymousOnly);
      if (!current()) return;
      const status = recoveryStatus(recoveryResults(active.session));
      if (status.completed) active.finishPausedVerification?.();
      return status;
    }
  };
}

export function useLinuxDoOperation(client: QueryClient) {
  const [operation] = useState(() => createLinuxDoOperation(client));
  const view = useSyncExternalStore(operation.subscribe, operation.snapshot);
  const { openingGeneration } = view.recoveryPanel;
  const { key } = view.browser;
  // An opening survives refresh and cookie handoff. Page commands belong to the displayed document only.
  const ownsOpening = useCallback(
    () => openingGeneration !== undefined && operation.panel.openingGeneration === openingGeneration,
    [openingGeneration, operation]
  );
  const ownsPage = useCallback(() => ownsOpening() && operation.key === key, [key, operation, ownsOpening]);
  return { operation, ...view, ownsOpening, ownsPage };
}
