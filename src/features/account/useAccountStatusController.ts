import { accountStatusUrl } from '@/domain/forum/sourceUrls';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import { CancelledError, useQuery } from '@tanstack/react-query';
import { isCanceledRequest } from '@/platform/network/errors';
import {
  accountSessionIdentityKey,
  accountSessionSnapshotFromEvent,
  accountSessionSnapshotFromObservation,
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  type AccountSessionSnapshot,
  type AccountStatusObservation,
  type ScopedSiteSessionEvent,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import { rejectUnauthorizedResponse, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { readAccountStatus } from '@/sources/accountRead';
import { accountQueryKeys, appQueryClient } from '@/platform/query/serverState';
import {
  readManagedCookieHeader as readManagedCookieHeaderFromNative,
  type ManagedCookieReadResult
} from '@/platform/network/managedCookies';
import { cancelForumSourceQueries, removeUnconfirmedForumSourceQueries } from './sessionQueryOwnership';
import { sessionSources, sourceCatalog, type SessionSource } from '@/domain/forum/sourceCatalog';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { initializeRef } from '@/ui/hooks/initializeRef';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import {
  loadPendingAccountMigrations,
  loadAccountSessionSnapshot,
  savePendingAccountMigrations,
  saveAccountSessionSnapshot
} from '@/platform/storage/accountSessionStore';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticOutcome,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';

type RefreshAccountStatusOptions = {
  silent?: boolean;
  onSiteChecked?: (site: SessionSource) => void | Promise<unknown>;
  reconcile?: (source: SessionSource) => Promise<AccountReconcileResult>;
};
type StatusSource = SessionSource;
type SnapshotUpdater = (current: AccountSessionSnapshot) => AccountSessionSnapshot;
type RestoredAccountRecords = {
  owner: AbortSignal;
  pendingMigrations: readonly SessionSource[];
  stored: readonly (readonly [SessionSource, AccountSessionSnapshot | null])[];
  trace: DiagnosticTrace;
};
type AccountRestoreRun = { owner: AbortSignal; promise: Promise<void>; cancel: () => void };
type AccountRestoreState =
  | { kind: 'reading'; records: RestoredAccountRecords | null }
  | { kind: 'failed'; records: null }
  | { kind: 'loaded'; records: RestoredAccountRecords }
  | { kind: 'restoring' | 'resuming'; records: RestoredAccountRecords; run: AccountRestoreRun }
  | { kind: 'ready'; records: RestoredAccountRecords; run: AccountRestoreRun };

type AccountProbeState =
  | { kind: 'idle'; generation: number }
  | {
      kind: 'running';
      generation: number;
      controller: AbortController;
      promise: Promise<AccountReconcileResult>;
      policy: {
        publishAnonymous: boolean;
        afterHandoff: boolean;
        protectedRead: boolean;
        foreground: boolean;
        clearingLogout: boolean;
      };
      surfaceGeneration: number;
      trace: DiagnosticTrace;
    };

const ACCOUNT_SESSION_MIGRATION_TIMEOUT_MS = 5_000;

async function readStoredSite(source: StatusSource, signal: AbortSignal) {
  try {
    return await withAbortableTimeout(() => loadAccountSessionSnapshot(source), { signal, timeoutMs: 5000 });
  } catch {
    return { ...createAccountSessionSnapshot(source), restoreFailed: true as const };
  }
}

function commitAccountSnapshot(source: StatusSource, update: SnapshotUpdater) {
  // setQueryData runs the updater synchronously. Keep both snapshots before structural sharing.
  let change!: { previous: AccountSessionSnapshot; next: AccountSessionSnapshot };
  appQueryClient.setQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source), (current) => {
    const previous = current || createAccountSessionSnapshot(source);
    const next = update(previous);
    change = { previous, next };
    return next;
  });
  return change;
}

const stopVerifying: SnapshotUpdater = (snapshot) => {
  if (snapshot.status === 'verifying' || snapshot.status === 'authorizing')
    return accountSessionSnapshotFromEvent(snapshot, {
      type: 'recovery-failed',
      message: snapshot.lastError || '本次验证未完成，请重试。'
    });
  return { ...snapshot, isVerifying: false };
};

function eventConfirmsTerminalIdentity(event: ScopedSiteSessionEvent) {
  return (
    event.type === 'login-expired' ||
    event.type === 'cleared' ||
    ((event.type === 'cookie-loaded' || event.type === 'session-updated') && event.loggedIn !== undefined)
  );
}

function hasAuthoritativeObservedIdentity(source: StatusSource, observed: AccountSessionSnapshot, failed?: boolean) {
  if (observed.site !== source || observed.identityTrust === 'unknown') return false;
  if (observed.identityTrust === 'none') return observed.site !== 'linuxdo' || !failed;
  return accountSessionIdentityKey(observed) !== `${observed.site}:anonymous`;
}

function isIncompleteStatus(result: AccountReconcileResult) {
  return result.status === 'unknown' || result.status === 'stale' || Boolean(result.partial);
}

// A failed snapshot write counts once in diagnostics, even if the identity check also failed.
// It does not turn a confirmed identity into a failed refresh in the UI.
function reconciliationErrors(
  results: readonly (AccountReconcileResult | null)[],
  persistenceFailures: WeakSet<AccountReconcileResult>
) {
  let errorCount = 0;
  let storageError = false;
  for (const result of results) {
    if (!result) continue;
    const writeFailed = persistenceFailures.has(result);
    if (writeFailed) storageError = true;
    if (writeFailed || isIncompleteStatus(result)) errorCount++;
  }
  return { errorCount, storageError };
}

type AccountActivity = 'logout' | 'handoff' | 'restore-failed' | 'restore-retrying' | undefined;
function useAccountSessionViewModel(source: StatusSource, activity: AccountActivity) {
  const { data: snapshot } = useQuery({
    enabled: false,
    initialData: () => createAccountSessionSnapshot(source),
    queryFn: async () => createAccountSessionSnapshot(source),
    queryKey: accountQueryKeys.snapshot(source)
  });
  return useMemo(() => {
    const view = createAccountSessionViewModel(snapshot);
    if (!activity) return view;
    if (activity === 'restore-retrying')
      return createAccountSessionViewModel({ ...snapshot, restoreFailed: true, isVerifying: true });
    if (activity === 'restore-failed') return createAccountSessionViewModel({ ...snapshot, restoreFailed: true });
    if (activity === 'logout') return { ...view, loggingOut: true as const, canWrite: false, summaryLabel: '退出中' };
    return createAccountSessionViewModel({ ...snapshot, handoffPending: true });
  }, [snapshot, activity]);
}

export function useAccountStatusController({
  accountActivity,
  isAuthSurfaceOpen,
  isSourceIdentityReady,
  enabledSources = sessionSources,
  enabledSourcesReady = true,
  getLinuxDoUserAgent,
  fetcher,
  getNodeSeekUserAgent,
  notify,
  onAccountStatusChanged,
  onNodeSeekHomepage,
  readManagedCookieHeader = readManagedCookieHeaderFromNative
}: {
  accountActivity?: (source: StatusSource) => AccountActivity;
  isAuthSurfaceOpen?: (source: StatusSource) => boolean;
  isSourceIdentityReady?: (source: StatusSource) => boolean;
  enabledSources?: readonly StatusSource[];
  enabledSourcesReady?: boolean;
  getLinuxDoUserAgent: () => string;
  fetcher: Fetcher;
  getNodeSeekUserAgent: () => string;
  notify: (message: string) => void;
  onAccountStatusChanged: (source: StatusSource) => void;
  onNodeSeekHomepage?: (overview: NonNullable<AccountStatusObservation['nodeSeekHomepage']>) => void;
  readManagedCookieHeader?: (exactUrl: string) => Promise<ManagedCookieReadResult>;
}) {
  const enabledInCatalogOrder = useMemo(
    () => sessionSources.filter((source) => enabledSources.includes(source)),
    [enabledSources]
  );
  const enabledSourcesRef = useCommittedRef(enabledInCatalogOrder);
  const lifetimeRef = useRef<AbortController>(null);
  initializeRef(lifetimeRef, () => new AbortController());

  const nodeseek = useAccountSessionViewModel('nodeseek', accountActivity?.('nodeseek'));
  const linuxdo = useAccountSessionViewModel('linuxdo', accountActivity?.('linuxdo'));
  const yaohuo = useAccountSessionViewModel('yaohuo', accountActivity?.('yaohuo'));
  const accountSessionViewModels = useMemo<SiteSessionViewModels>(
    () => ({ linuxdo, nodeseek, yaohuo }),
    [linuxdo, nodeseek, yaohuo]
  );

  const setLogoutPending = useCallback(async (source: StatusSource, pending: boolean, ownsIdentity: () => boolean) => {
    if (!ownsIdentity()) return false;
    const key = accountQueryKeys.snapshot(source);
    const readSnapshot = () => appQueryClient.getQueryData<AccountSessionSnapshot>(key);
    const previous = readSnapshot();
    if (!previous) return false;
    if (Boolean(previous.logoutPending) === pending) return true;
    const identityKey = accountSessionIdentityKey(previous);
    const ownsMarker = () => {
      const current = readSnapshot();
      return Boolean(current?.logoutPending && accountSessionIdentityKey(current) === identityKey && ownsIdentity());
    };
    const next: AccountSessionSnapshot = { ...previous, logoutPending: pending ? true : undefined };
    if (pending) appQueryClient.setQueryData(key, next);
    let persisted = false;
    try {
      persisted = await saveAccountSessionSnapshot(next, undefined, ownsMarker);
      return persisted;
    } finally {
      // A new logout blocks access immediately. A confirmed rollback must survive a restart.
      if ((pending ? !persisted : persisted) && ownsMarker()) {
        commitAccountSnapshot(source, (snapshot) => ({ ...snapshot, logoutPending: undefined }));
      }
    }
  }, []);

  // React receives records and ready; synchronous admission stays with the owned restore.
  const [restoreState, setRestoreState] = useState<AccountRestoreState>(() => ({ kind: 'reading', records: null }));
  const restoreRef = useRef(restoreState);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const retryStoredAccounts = useCallback(() => {
    if (restoreRef.current.kind !== 'failed') return;
    const reading: AccountRestoreState = { kind: 'reading', records: null };
    restoreRef.current = reading;
    setRestoreState(reading);
    setRestoreAttempt((attempt) => attempt + 1);
  }, []);
  const hydrated = restoreState.kind === 'ready' || restoreState.kind === 'resuming';
  const settleAccountSessionHandoff = useCallback((source: StatusSource, error?: string) => {
    if (lifetimeRef.current.signal.aborted) return;
    commitAccountSnapshot(source, (current) => ({
      ...current,
      handoffPending: error ? true : undefined,
      isVerifying: false,
      lastError: error || current.lastError
    }));
  }, []);
  const restoredAccounts = restoreState.records;
  const interruptedSources = useMemo(
    () =>
      restoredAccounts?.stored
        .filter(([, snapshot]) => snapshot?.handoffPending || snapshot?.logoutPending)
        .map(([source]) => source) || [],
    [restoredAccounts]
  );
  const retryStoredSite = useCallback(
    async (source: StatusSource) => {
      const key = accountQueryKeys.snapshot(source);
      const current = appQueryClient.getQueryData<AccountSessionSnapshot>(key);
      if (!current?.restoreFailed || current.isVerifying) return;
      const owner = lifetimeRef.current.signal;
      const pending = appQueryClient.setQueryData(key, { ...current, isVerifying: true });
      const recovered = await readStoredSite(source, owner);
      if (owner.aborted || appQueryClient.getQueryData(key) !== pending) return;
      appQueryClient.setQueryData(key, recovered ?? createAccountSessionSnapshot(source));
      if (recovered?.restoreFailed) {
        notify(sourceCatalog[source].label + ' 本地账号读取失败，请重试。');
        return;
      }
      const restore = restoreRef.current;
      if (!('run' in restore)) return;
      const stored = restore.records.stored.map((entry) =>
        entry[0] === source ? ([source, recovered] as const) : entry
      );
      const updated = { ...restore, records: { ...restore.records, stored } };
      restoreRef.current = updated;
      setRestoreState(updated);
    },
    [notify]
  );
  const [persistenceFailures] = useState(() => new WeakSet<AccountReconcileResult>());

  const probesRef = useRef<Record<StatusSource, AccountProbeState>>(null);
  initializeRef(probesRef, () => ({
    linuxdo: { kind: 'idle', generation: 0 },
    nodeseek: { kind: 'idle', generation: 0 },
    yaohuo: { kind: 'idle', generation: 0 }
  }));

  const supersedeProbe = useCallback((source: StatusSource, reason: DiagnosticFields['reason'] = 'superseded') => {
    const activeProbe = probesRef.current[source];
    probesRef.current[source] = { kind: 'idle', generation: activeProbe.generation + 1 };
    if (activeProbe.kind === 'idle') return;
    activeProbe.controller.abort();
    finishDiagnosticTrace(activeProbe.trace, 'stale', { source, reason });
  }, []);

  useEffect(() => {
    if (lifetimeRef.current.signal.aborted) {
      lifetimeRef.current = new AbortController();
      const reading: AccountRestoreState = { kind: 'reading', records: restoreRef.current.records };
      restoreRef.current = reading;
      setRestoreState((current) => (current.kind === 'ready' || current.kind === 'resuming' ? reading : current));
    }
    const owner = lifetimeRef.current;
    return () => {
      owner.abort();
      const restore = restoreRef.current;
      if ('run' in restore && restore.run.owner === owner.signal) restore.run.cancel();
      for (const source of sessionSources) {
        const active = probesRef.current[source];
        supersedeProbe(source, 'canceled');
        if (active.kind === 'running') commitAccountSnapshot(source, stopVerifying);
      }
    };
  }, [supersedeProbe]);

  const beginAccountSessionClear = useCallback(
    (source: StatusSource) => {
      const owner = lifetimeRef.current.signal;
      const wasProbing = probesRef.current[source].kind === 'running';
      supersedeProbe(source);
      if (wasProbing) commitAccountSnapshot(source, stopVerifying);
      const generation = probesRef.current[source].generation;
      return () =>
        !owner.aborted &&
        lifetimeRef.current.signal === owner &&
        probesRef.current[source].generation === generation &&
        enabledSourcesRef.current.includes(source);
    },
    [supersedeProbe]
  );

  const applyAccountSessionEvent = useCallback(
    (event: ScopedSiteSessionEvent) => {
      const owner = lifetimeRef.current.signal;
      if (
        owner.aborted ||
        !enabledSourcesRef.current.includes(event.site) ||
        appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(event.site))?.restoreFailed
      )
        return false;
      const terminalEvent = eventConfirmsTerminalIdentity(event);
      if (terminalEvent) supersedeProbe(event.site);
      const { next, previous } = commitAccountSnapshot(event.site, (current) =>
        accountSessionSnapshotFromEvent(current, event)
      );
      if (accountSessionIdentityKey(previous) !== accountSessionIdentityKey(next)) {
        onAccountStatusChanged(event.site);
      }
      if (terminalEvent && (next.identityTrust === 'confirmed' || next.identityTrust === 'none')) {
        const generation = probesRef.current[event.site].generation;
        void saveAccountSessionSnapshot(next).catch(() => {
          if (
            owner.aborted ||
            lifetimeRef.current.signal !== owner ||
            probesRef.current[event.site].generation !== generation ||
            !enabledSourcesRef.current.includes(event.site)
          )
            return;
          commitAccountSnapshot(event.site, (current) => ({
            ...current,
            lastError: `${sourceCatalog[event.site].label} 账号状态已更新，但本机保存失败。`
          }));
        });
      }
      return true;
    },
    [onAccountStatusChanged, supersedeProbe]
  );

  const beginAccountIdentityCheck = useCallback((source: StatusSource, surfaceGeneration?: number) => {
    if (lifetimeRef.current.signal.aborted || !enabledSourcesRef.current.includes(source)) return;
    if (surfaceGeneration !== undefined) {
      const activeProbe = probesRef.current[source];
      const generation = Math.max(activeProbe.generation + 1, surfaceGeneration);
      if (activeProbe.kind === 'running' && activeProbe.surfaceGeneration < surfaceGeneration) {
        probesRef.current[source] = { kind: 'idle', generation };
        activeProbe.controller.abort();
        finishDiagnosticTrace(activeProbe.trace, 'stale', { source, reason: 'superseded' });
      } else {
        probesRef.current[source] = { ...activeProbe, generation };
      }
    }
    commitAccountSnapshot(source, (current) => ({
      ...current,
      isVerifying: true,
      lastError: undefined
    }));
  }, []);

  const reconcileAccountStatus = useCallback(
    (
      source: StatusSource,
      options: {
        previousLinuxDoAccount?: string;
        publishAnonymous?: boolean;
        yaohuoIdentityOnly?: boolean;
        foreground?: boolean;
        signal?: AbortSignal;
        surfaceGeneration?: number;
        parentTraceId?: string;
        beforeProbe?: () => Promise<void>;
        clearPendingLogout?: (isCurrent: () => boolean) => Promise<boolean>;
        prepareReadRecheck?: () => { ready: Promise<void>; release: () => Promise<void> };
      } = {}
    ): Promise<AccountReconcileResult> => {
      const owner = lifetimeRef.current.signal;
      if (
        owner.aborted ||
        appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source))?.restoreFailed
      )
        return Promise.resolve({ status: 'stale' });
      if (!enabledSourcesRef.current.includes(source)) {
        const trace = beginDiagnosticTrace('session', 'account-reconcile', { source });
        finishDiagnosticTrace(trace, 'stale', { source, reason: 'source_disabled' });
        return Promise.resolve({ status: 'stale' });
      }
      const requestedSurfaceGeneration = options.surfaceGeneration || 0;
      const activeProbe = probesRef.current[source];
      if (
        activeProbe.kind === 'running' &&
        requestedSurfaceGeneration > 0 &&
        requestedSurfaceGeneration < activeProbe.surfaceGeneration
      )
        return Promise.resolve({ status: 'stale' });
      if (
        activeProbe.kind === 'running' &&
        requestedSurfaceGeneration <= activeProbe.surfaceGeneration &&
        (!options.beforeProbe || activeProbe.policy.afterHandoff) &&
        (!options.prepareReadRecheck || activeProbe.policy.protectedRead || activeProbe.policy.clearingLogout) &&
        (source !== 'nodeseek' ||
          !options.foreground ||
          activeProbe.policy.foreground ||
          activeProbe.policy.afterHandoff ||
          activeProbe.policy.clearingLogout)
      ) {
        if (options.publishAnonymous !== false) activeProbe.policy.publishAnonymous = true;
        markDiagnosticStage(activeProbe.trace, 'guard', {
          source,
          state: 'busy',
          reason: 'duplicate',
          parentTraceId: options.parentTraceId
        });
        return activeProbe.promise;
      }
      if (activeProbe.kind === 'running') {
        activeProbe.controller.abort();
        finishDiagnosticTrace(activeProbe.trace, 'stale', { source, reason: 'superseded' });
      }
      beginAccountIdentityCheck(source);
      const generation =
        options.surfaceGeneration === undefined
          ? probesRef.current[source].generation + 1
          : Math.max(probesRef.current[source].generation + 1, options.surfaceGeneration);
      probesRef.current[source] = { kind: 'idle', generation };
      const trace = beginDiagnosticTrace('session', 'account-reconcile', {
        source,
        generation,
        surfaceGeneration: requestedSurfaceGeneration,
        accountCheckTrigger: options.parentTraceId
          ? 'read-failure'
          : requestedSurfaceGeneration
            ? 'surface-close'
            : 'explicit-refresh',
        parentTraceId: options.parentTraceId
      });
      const settle = (result: AccountReconcileResult, outcome: DiagnosticOutcome, fields: DiagnosticFields = {}) => {
        if (fields.reason === 'storage_error') persistenceFailures.add(result);
        finishDiagnosticTrace(trace, outcome, { source, generation, ...fields });
        return result;
      };
      const controller = new AbortController();
      const policy = {
        publishAnonymous: options.publishAnonymous !== false,
        afterHandoff: Boolean(options.beforeProbe),
        protectedRead: Boolean(options.prepareReadRecheck),
        foreground: options.foreground === true,
        clearingLogout: false
      };
      const isCurrent = () =>
        !owner.aborted &&
        lifetimeRef.current.signal === owner &&
        probesRef.current[source].generation === generation &&
        enabledSourcesRef.current.includes(source) &&
        !controller.signal.aborted;
      const stale = () =>
        settle({ status: 'stale' }, controller.signal.aborted || owner.aborted ? 'canceled' : 'stale', {
          reason: !enabledSourcesRef.current.includes(source)
            ? 'source_disabled'
            : probesRef.current[source].generation !== generation
              ? 'superseded'
              : 'canceled'
        });
      const abortProbe = () => {
        controller.abort();
        finishDiagnosticTrace(trace, 'canceled', { source, generation, reason: 'canceled' });
      };
      if (options.signal?.aborted) abortProbe();
      else options.signal?.addEventListener('abort', abortProbe, { once: true });
      const promise = Promise.resolve().then(async (): Promise<AccountReconcileResult> => {
        let releaseReadRecheck: (() => Promise<void>) | undefined;
        try {
          if (!isCurrent()) return stale();
          if (options.beforeProbe) {
            await options.beforeProbe();
            if (!isCurrent()) return stale();
          }
          if (options.prepareReadRecheck) {
            const protection = options.prepareReadRecheck();
            releaseReadRecheck = protection.release;
            await protection.ready;
            if (!isCurrent()) return stale();
          }
          const observation = await withAbortableTimeout(
            (signal) =>
              readAccountStatus(source, {
                fetcher: withDiagnosticFetcher(
                  trace,
                  source === 'linuxdo' ? fetcher : rejectUnauthorizedResponse(source, fetcher)
                ),
                linuxDoUserAgent: getLinuxDoUserAgent(),
                requireLinuxDoInitialization: Boolean(options.previousLinuxDoAccount),
                nodeSeekUserAgent: getNodeSeekUserAgent(),
                readManagedCookieHeader,
                signal,
                foreground: options.foreground,
                yaohuoIdentityOnly: options.yaohuoIdentityOnly
              }),
            { signal: controller.signal }
          );
          if (!isCurrent()) return stale();
          markDiagnosticStage(trace, 'parse', { source, hasDegradation: observation.failed === true });
          const snapshotKey = accountQueryKeys.snapshot(source);
          const previous =
            appQueryClient.getQueryData<AccountSessionSnapshot>(snapshotKey) || createAccountSessionSnapshot(source);
          const next = accountSessionSnapshotFromObservation(previous, observation);
          // An uninitialized website verification may only recover the previous
          // forum account with both session cookies observed after handoff.
          if (
            options.previousLinuxDoAccount &&
            next.status === 'logged-in' &&
            accountSessionIdentityKey(next) !== options.previousLinuxDoAccount
          ) {
            throw new Error('网站登录初始化尚未完成，请重新打开登录页后检测登录。');
          }
          if (!hasAuthoritativeObservedIdentity(source, next, observation.failed)) {
            const message = next.lastError || `${sourceCatalog[source].label} 账号状态暂时无法确认。`;
            commitAccountSnapshot(source, (current) => ({ ...current, isVerifying: false, lastError: message }));
            return settle(
              {
                status: 'unknown',
                error: message,
                errorInfo: { kind: 'ordinary', message, reason: 'invalid_account_observation', retryable: true }
              },
              'failure',
              { state: 'unconfirmed', reason: 'invalid_response' }
            );
          }
          if (next.identityTrust === 'none' && !policy.publishAnonymous) {
            return settle(
              { status: 'anonymous', session: next, partial: observation.failed },
              observation.failed ? 'partial' : 'success',
              { state: 'anonymous' }
            );
          }
          if (next.identityTrust === 'none' && previous.logoutPending) {
            if (!options.clearPendingLogout) return stale();
            policy.clearingLogout = true;
            const cleared = await options.clearPendingLogout(isCurrent);
            if (!cleared) return stale();
            return settle({ status: 'anonymous', session: next }, 'success', { state: 'anonymous' });
          }
          appQueryClient.setQueryData(snapshotKey, next);
          const previousIdentity = accountSessionIdentityKey(previous);
          const hasIdentityChanged = previousIdentity !== accountSessionIdentityKey(next);
          const previousIdentityWasKnown =
            previous.identityTrust === 'none' || previousIdentity !== `${source}:anonymous`;
          const knownIdentityChanged = previousIdentityWasKnown && hasIdentityChanged;
          if (knownIdentityChanged) onAccountStatusChanged(source);
          if (!previousIdentityWasKnown) removeUnconfirmedForumSourceQueries(source);
          if (
            source === 'nodeseek' &&
            observation.nodeSeekHomepage &&
            next.currentUser?.id === observation.nodeSeekHomepage.userId
          )
            onNodeSeekHomepage?.(observation.nodeSeekHomepage);
          markDiagnosticStage(trace, 'apply', {
            source,
            state: 'applied',
            hasIdentityChanged
          });
          markDiagnosticStage(trace, 'persist', { source, state: 'started' });
          const persisted = await saveAccountSessionSnapshot(next).catch(() => false);
          if (!isCurrent()) return stale();
          if (!persisted) {
            commitAccountSnapshot(source, (current) => ({
              ...current,
              lastError: `${sourceCatalog[source].label} 账号状态已确认，但本机保存失败。`
            }));
          }
          const completion: DiagnosticFields = {
            didPersist: persisted,
            ...(persisted ? {} : { reason: 'storage_error' })
          };
          const outcome = observation.failed || !persisted ? 'partial' : 'success';
          if (next.identityTrust === 'none') {
            return settle({ status: 'anonymous', session: next, partial: observation.failed }, outcome, {
              ...completion,
              state: 'anonymous'
            });
          }
          return settle(
            {
              status: knownIdentityChanged ? 'changed' : 'same',
              session: next,
              partial: observation.failed
            },
            outcome,
            { ...completion, state: 'confirmed', hasIdentityChanged: knownIdentityChanged }
          );
        } catch (error) {
          if (!isCurrent()) return stale();
          if (error instanceof CancelledError || isCanceledRequest(error))
            return settle({ status: 'stale' }, 'canceled', { reason: 'canceled' });
          const errorInfo = sourceErrorFromUnknown(source, error);
          commitAccountSnapshot(source, (current) => ({
            ...current,
            isVerifying: false,
            lastError: errorInfo.message
          }));
          return settle({ status: 'unknown', error: errorInfo.message, errorInfo }, 'failure', {
            state: 'unconfirmed',
            reason: normalizeDiagnosticReason(error)
          });
        } finally {
          if (releaseReadRecheck) await releaseReadRecheck();
          options.signal?.removeEventListener('abort', abortProbe);
          const current = probesRef.current[source];
          if (current.kind === 'running' && current.promise === promise) {
            probesRef.current[source] = { kind: 'idle', generation: current.generation };
            commitAccountSnapshot(source, stopVerifying);
          }
        }
      });
      probesRef.current[source] = {
        kind: 'running',
        generation,
        controller,
        promise,
        policy,
        trace,
        surfaceGeneration: requestedSurfaceGeneration
      };
      return promise;
    },
    [
      beginAccountIdentityCheck,
      fetcher,
      getLinuxDoUserAgent,
      getNodeSeekUserAgent,
      onAccountStatusChanged,
      onNodeSeekHomepage,
      persistenceFailures,
      readManagedCookieHeader
    ]
  );

  const restoreCommands = useCommittedRef({
    readManagedCookieHeader,
    reconcileAccountStatus,
    isAuthSurfaceOpen,
    isSourceIdentityReady
  });
  useEffect(() => {
    const owner = lifetimeRef.current.signal;
    const trace = beginDiagnosticTrace('session', 'account-restore', { store: 'account-session' });
    recordStartupPhase('sessions-start');
    void Promise.all([
      loadPendingAccountMigrations(),
      Promise.all(sessionSources.map(async (source) => [source, await readStoredSite(source, owner)] as const))
    ])
      .then(([pendingMigrations, stored]) => {
        if (owner.aborted || lifetimeRef.current.signal !== owner) return;
        recordStartupPhase('sessions-read');
        const loaded: AccountRestoreState = { kind: 'loaded', records: { owner, pendingMigrations, stored, trace } };
        restoreRef.current = loaded;
        setRestoreState(loaded);
      })
      .catch(() => {
        if (owner.aborted || lifetimeRef.current.signal !== owner) return;
        finishDiagnosticTrace(trace, 'failure', { reason: 'storage_error' });
        const failed: AccountRestoreState = { kind: 'failed', records: null };
        restoreRef.current = failed;
        setRestoreState(failed);
      });
    return () => {
      finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
    };
  }, [restoreAttempt]);

  useEffect(() => {
    const restore = restoreRef.current;
    if (
      !enabledSourcesReady ||
      restore !== restoreState ||
      (restore.kind !== 'loaded' && restore.kind !== 'ready') ||
      restore.records.owner !== lifetimeRef.current.signal ||
      restore.records.owner.aborted
    )
      return;
    const records = restore.records;
    const owner = records.owner;
    const initial = restore.kind === 'loaded';
    const candidates = records.pendingMigrations;
    const deferred = candidates.filter(
      (source) =>
        !enabledSourcesRef.current.includes(source) ||
        isSourceIdentityReady?.(source) === false ||
        records.stored.some(([site, snapshot]) => site === source && snapshot?.restoreFailed)
    );
    const eligible = candidates.filter((source) => !deferred.includes(source));
    if (!initial && !eligible.length) return;
    const restoreTrace = initial
      ? records.trace
      : beginDiagnosticTrace('session', 'account-restore', { store: 'account-session' });
    let migrationTrace: DiagnosticTrace | undefined;
    const isCurrent = () => {
      const current = restoreRef.current;
      return !owner.aborted && lifetimeRef.current.signal === owner && 'run' in current && current.run === run;
    };
    const degradeRestore = (fields: DiagnosticFields) => {
      hintDiagnosticOutcome(restoreTrace, 'partial', fields);
      if (migrationTrace) hintDiagnosticOutcome(migrationTrace, 'partial', fields);
    };
    const run: AccountRestoreRun = {
      owner,
      cancel: () => {
        if (migrationTrace) finishDiagnosticTrace(migrationTrace, 'canceled', { reason: 'canceled' });
        finishDiagnosticTrace(restoreTrace, 'canceled', { reason: 'canceled' });
      },
      promise: Promise.resolve().then(async () => {
        try {
          const { stored } = records;
          if (!isCurrent()) return;
          let restoredCount = 0;
          if (initial)
            for (const [source, snapshot] of stored) {
              if (!snapshot) continue;
              appQueryClient.setQueryData(accountQueryKeys.snapshot(source), snapshot);
              if (snapshot.restoreFailed) degradeRestore({ source, reason: 'storage_error' });
              else restoredCount++;
            }
          markDiagnosticStage(restoreTrace, 'apply', { state: 'restored', itemCount: restoredCount });
          if (!eligible.length) {
            finishDiagnosticTrace(restoreTrace, 'success', { state: 'restored', itemCount: restoredCount });
            return;
          }
          migrationTrace = beginDiagnosticTrace('session', 'account-migration', {
            parentTraceId: restoreTrace.traceId
          });
          const trace = migrationTrace;
          let candidateCount = 0;
          const ownedProbes: { source: StatusSource; promise: Promise<AccountReconcileResult> }[] = [];
          await withAbortableTimeout(
            (signal) =>
              Promise.all(
                eligible.map(async (source) => {
                  // Interrupted logins and logouts have their own reconciliation after hydration.
                  const snapshot = stored.find(([site]) => site === source)?.[1];
                  if (snapshot?.handoffPending || snapshot?.logoutPending) return null;
                  // A deferred migration can now overlap a foreground login or a manual check.
                  const probe = probesRef.current[source];
                  const canMigrate = () =>
                    probesRef.current[source] === probe &&
                    enabledSourcesRef.current.includes(source) &&
                    restoreCommands.current.isSourceIdentityReady?.(source) !== false &&
                    !restoreCommands.current.isAuthSurfaceOpen?.(source);
                  if (probe.kind !== 'idle' || !canMigrate()) return null;
                  const url = accountStatusUrl[source];
                  try {
                    const result = await withAbortableTimeout(
                      () => restoreCommands.current.readManagedCookieHeader(url),
                      { signal }
                    );
                    if (!isCurrent() || signal.aborted) return null;
                    const hasCookie = result.status === 'ok' && !!result.header.trim();
                    markDiagnosticStage(trace, 'credential', {
                      source,
                      state: result.status === 'ok' ? 'complete' : 'failed',
                      hasCookie
                    });
                    if (result.status !== 'ok')
                      degradeRestore({ reason: result.status === 'unsupported' ? 'unsupported' : 'storage_error' });
                    if (!hasCookie) return null;
                  } catch (error) {
                    if (!isCurrent() || signal.aborted) return null;
                    const reason = normalizeDiagnosticReason(error);
                    markDiagnosticStage(trace, 'credential', { source, state: 'failed', reason });
                    degradeRestore({ reason });
                    return null;
                  }
                  if (!canMigrate()) return null;
                  candidateCount += 1;
                  const promise = restoreCommands.current.reconcileAccountStatus(source, { signal });
                  ownedProbes.push({ source, promise });
                  return promise;
                })
              ),
            { signal: owner, timeoutMs: ACCOUNT_SESSION_MIGRATION_TIMEOUT_MS }
          )
            .then((results) => {
              if (!isCurrent()) return;
              const { errorCount, storageError } = reconciliationErrors(results, persistenceFailures);
              if (errorCount) degradeRestore({ errorCount, ...(storageError ? { reason: 'storage_error' } : {}) });
            })
            .catch(async (error) => {
              if (!isCurrent()) return;
              degradeRestore({ reason: normalizeDiagnosticReason(error) });
              for (const { source, promise } of ownedProbes) {
                const current = probesRef.current[source];
                if (current.kind === 'idle' || current.promise !== promise) continue;
                supersedeProbe(source);
                commitAccountSnapshot(source, stopVerifying);
              }
              await Promise.allSettled(ownedProbes.map(({ promise }) => promise));
            });
          if (!isCurrent()) return;
          markDiagnosticStage(migrationTrace, 'persist', { state: 'started' });
          await savePendingAccountMigrations(deferred).catch(() => {
            if (isCurrent()) degradeRestore({ reason: 'storage_error' });
          });
          if (!isCurrent()) return;
          finishDiagnosticTrace(migrationTrace, 'success', { state: 'complete', candidateCount });
          finishDiagnosticTrace(restoreTrace, 'success', { state: 'restored', itemCount: restoredCount });
        } catch (error) {
          if (!isCurrent()) return;
          if (migrationTrace)
            finishDiagnosticTrace(migrationTrace, 'failure', { reason: normalizeDiagnosticReason(error) });
          finishDiagnosticTrace(restoreTrace, 'failure', { reason: 'storage_error' });
          throw error;
        }
      })
    };
    restoreRef.current = { kind: initial ? 'restoring' : 'resuming', records, run };
    void run.promise.then(() => {
      if (!isCurrent()) return;
      const ready: AccountRestoreState = {
        kind: 'ready',
        records: { ...(restoreRef.current.records ?? records), pendingMigrations: deferred },
        run
      };
      restoreRef.current = ready;
      setRestoreState(ready);
      if (initial) recordStartupPhase('sessions-ready');
    });
  }, [
    enabledSourcesReady,
    enabledInCatalogOrder,
    enabledSourcesRef,
    isSourceIdentityReady,
    persistenceFailures,
    restoreCommands,
    restoreState,
    supersedeProbe
  ]);

  const previousEnabledSourcesRef = useRef(enabledInCatalogOrder);
  useEffect(() => {
    const previous = previousEnabledSourcesRef.current;
    const current = enabledSourcesRef.current;
    for (const source of previous) {
      if (current.includes(source)) continue;
      supersedeProbe(source, 'source_disabled');
      void cancelForumSourceQueries(source, appQueryClient, false);
      commitAccountSnapshot(source, stopVerifying);
    }
    previousEnabledSourcesRef.current = current;
  }, [enabledInCatalogOrder, supersedeProbe]);

  const statusBusy = enabledSourcesRef.current.some((source) => accountSessionViewModels[source].isVerifying);
  const refreshAccountStatus = useCallback(
    async (options: RefreshAccountStatusOptions = {}) => {
      const sources = enabledSourcesRef.current;
      const trace = beginDiagnosticTrace('session', 'account-refresh', {
        itemCount: sources.length,
        mode: options.silent ? 'silent' : 'manual'
      });
      if (sources.length === 0) {
        finishDiagnosticTrace(trace, 'noop', { state: 'no-enabled-sources', reason: 'source_disabled' });
        return;
      }
      const results = await Promise.all(
        sources.map(async (source) => {
          const result = await (options.reconcile || reconcileAccountStatus)(source);
          if (result.status === 'same') await options.onSiteChecked?.(source);
          return result;
        })
      );
      const { errorCount, storageError } = reconciliationErrors(results, persistenceFailures);
      const allStale = results.every((result) => result.status === 'stale');
      finishDiagnosticTrace(trace, allStale ? 'stale' : errorCount ? 'partial' : 'success', {
        itemCount: results.length,
        errorCount,
        ...(storageError ? { reason: 'storage_error' } : allStale ? { reason: 'stale' } : {})
      });
      if (options.silent || allStale) return;
      const failedSites = results.flatMap((result, index) =>
        isIncompleteStatus(result) ? [sourceCatalog[sources[index]].label] : []
      );
      notify(failedSites.length ? `账号状态部分刷新失败：${failedSites.join('、')}` : '账号状态已刷新');
    },
    [notify, persistenceFailures, reconcileAccountStatus]
  );

  return {
    accountSessionViewModels,
    isProbeRunning: (source: StatusSource) => probesRef.current[source].kind === 'running',
    applyAccountSessionEvent,
    beginAccountIdentityCheck,
    beginAccountSessionClear,
    setLogoutPending,
    hydrated,
    interruptedSources,
    reconcileAccountStatus,
    refreshAccountStatus,
    restoreFailed: restoreState.kind === 'failed',
    retryStoredAccounts,
    retryStoredSite,
    statusBusy,
    settleAccountSessionHandoff
  };
}
