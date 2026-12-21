import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { confirmedAccountIdentityKey, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { NotificationSessionAccess, RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { Fetcher } from '@/platform/network/request';
import { appQueryClient, forumQueryKeys, notificationQueries } from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { createNotificationReadBlocks, notificationReadAction } from './notificationReadBlocks';
import { createNotificationGateway, type NotificationAccessReader } from '@/sources/notificationGateway';
import { readForegroundNotificationAccess } from '@/sources/notificationForegroundAccess';
import {
  clearNotificationSourceForContentDisable,
  confirmDisabledNotificationDismissal,
  defaultNotificationState,
  loadNotificationState,
  notificationBackgroundRegistration,
  notificationDeliveryAllowed,
  readNotificationDeliveryScope,
  markAndroidNotificationPermissionRequestStarted,
  notificationWorkerStore,
  recordNotificationSnapshot,
  resetNotificationSourceIdentity,
  setGlobalNotificationIntent,
  setSourceNotificationIntent,
  type NotificationState
} from '@/platform/notifications/notificationStore';
import {
  dismissSourceNotification,
  dismissSourceNotificationExact,
  ensureMessageNotificationChannel,
  notificationPermissionGranted,
  notificationWorkerSystem,
  openNotificationSystemSettings,
  requestNotificationPermission,
  syncNotificationBackgroundRegistration
} from '@/platform/notifications/notificationSystem';
import { runNotificationBackgroundWorker } from '@/platform/notifications/notificationWorker';
import {
  notificationSourceLifecycles,
  notificationSourceCleanupSettled
} from '@/platform/notifications/notificationSourceLifecycle';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { beginDiagnosticTrace, finishDiagnosticTrace, recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { useNotificationNavigation } from './useNotificationNavigation';
import { createNotificationBootstrap } from './notificationBootstrap';
import { createNotificationForegroundDeliveries, type ForegroundDelivery } from './notificationForegroundDeliveries';

export type NotificationOperationOutcome =
  { status: 'completed'; granted: boolean } | { status: 'permission-read-failed' } | { status: 'invalidated' };

const digestDismissals = createKeyedSerialRunner<NotificationSource>();
let activeNotificationsRuntimeOwner: symbol | null = null;

type AndroidPermissionRequest = {
  system: Promise<PromiseSettledResult<boolean>>;
  markerWrite?: Promise<boolean>;
};

let activeAndroidPermissionRequest: AndroidPermissionRequest | null = null;

function startAndroidPermissionRequest() {
  let native: Promise<boolean>;
  try {
    native = requestNotificationPermission({ prepareChannel: false });
  } catch (error) {
    native = Promise.reject(error);
  }
  const system = native.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason })
  );
  const request: AndroidPermissionRequest = { system };
  activeAndroidPermissionRequest = request;
  return request;
}

function persistAndroidPermissionRequest(request: AndroidPermissionRequest) {
  request.markerWrite ??= Promise.resolve()
    .then(markAndroidNotificationPermissionRequestStarted)
    .then(
      () => true,
      (error: unknown) => {
        recordDiagnosticError('app', 'notification-permission', error);
        request.markerWrite = undefined;
        return false;
      }
    );
  return request.markerWrite;
}

async function settleAndroidPermissionRequest(request: AndroidPermissionRequest, marker: Promise<boolean>) {
  const [system, persisted] = await Promise.all([request.system, marker]);
  if (persisted && activeAndroidPermissionRequest === request) activeAndroidPermissionRequest = null;
  return system;
}

function notificationIdentity(source: NotificationSource, sessions: SiteSessionViewModels, state: NotificationState) {
  const session = sessions[source];
  if (session.identityTrust === 'unknown' || session.loggingOut) return state.sources[source].identityKey;
  return confirmedAccountIdentityKey(session);
}

// Keep lifecycle effects stable when a render recreates the same ordered selection.
function useOrderedSources(sources: readonly NotificationSource[]) {
  const key = sources.join('|');
  return useMemo(() => ({ key, sources: key ? (key.split('|') as NotificationSource[]) : [] }), [key]);
}

type NotificationIdentities = Partial<Record<NotificationSource, string>>;
type NotificationSnapshotTarget = Parameters<typeof forumQueryKeys.notificationSnapshot>[0];
type SourceState = NotificationState['sources'][NotificationSource];

function sourceStateAfterRead(saved: SourceState, before: SourceState, local: SourceState) {
  const savedGeneration = saved.deliveryGeneration ?? 0;
  const localGeneration = local.deliveryGeneration ?? 0;
  return savedGeneration > localGeneration || (savedGeneration === localGeneration && before === local) ? saved : local;
}

export function useNotificationsRuntime({
  appActive,
  hasCommittedSourceSettings,
  visibleNotificationSources,
  persistedNotificationAccess,
  fetcher,
  getLinuxDoUserAgent,
  getNodeSeekUserAgent,
  onSessionExpired,
  openSource,
  privateAccessAllowed,
  requestAccountRecheck,
  remoteReady,
  sessionEpochs,
  sessions
}: {
  appActive: boolean;
  hasCommittedSourceSettings: boolean;
  visibleNotificationSources: readonly NotificationSource[];
  persistedNotificationAccess: {
    enabled: readonly NotificationSource[];
    disableCounts: Partial<Record<NotificationSource, number>>;
  };
  fetcher: Fetcher;
  getLinuxDoUserAgent: () => string;
  getNodeSeekUserAgent: () => string;
  onSessionExpired: (source: NotificationSource, requestSessionEpoch: number) => void;
  openSource: (source?: NotificationSource) => boolean;
  privateAccessAllowed: (source: NotificationSource, identityKey: string, access: NotificationSessionAccess) => boolean;
  requestAccountRecheck: RequestAccountRecheck;
  remoteReady: boolean;
  sessionEpochs: ForumSessionEpochs;
  sessions: SiteSessionViewModels;
}) {
  const [bootstrap] = useState(createNotificationBootstrap);
  const { storage, permission } = useSyncExternalStore(bootstrap.subscribe, bootstrap.getSnapshot);
  const ready = storage === 'restored';
  const runtimeReady = ready && hasCommittedSourceSettings;
  const { disableCounts } = persistedNotificationAccess;
  const { sources: committedSources } = useOrderedSources(
    hasCommittedSourceSettings
      ? notificationSources.filter((source) => persistedNotificationAccess.enabled.includes(source))
      : []
  );
  // A settings preview changes the foreground surface. Only committed changes revoke a saved registration.
  const { sources: visibleSources } = useOrderedSources(hasCommittedSourceSettings ? visibleNotificationSources : []);
  const { key: foregroundSourcesKey, sources: foregroundSources } = useOrderedSources(
    committedSources.filter((source) => visibleSources.includes(source))
  );
  const previousAppActiveRef = useRef(appActive);
  const sourceLifecycleSnapshot = useSyncExternalStore(
    notificationSourceLifecycles.subscribe,
    notificationSourceLifecycles.getSnapshot
  );
  const [loadedLifecycles, setLoadedLifecycles] = useState(notificationSourceLifecycles.getSnapshot);
  const accessRef = useRef({
    runtimeReady: false,
    hasCommittedSourceSettings: false,
    committedSources,
    foregroundSources,
    disableCounts,
    loadedLifecycles,
    identitySignature: ''
  });
  const { sources: availableSources } = useOrderedSources(
    runtimeReady
      ? committedSources.filter((source) =>
          notificationSourceCleanupSettled(sourceLifecycleSnapshot, loadedLifecycles, source)
        )
      : []
  );
  const { sources: operationalSources } = useOrderedSources(
    availableSources.filter((source) => visibleSources.includes(source))
  );
  const [runtimeOwner] = useState(() => Symbol('notifications-runtime'));
  const ownsRuntime = useCallback(() => activeNotificationsRuntimeOwner === runtimeOwner, [runtimeOwner]);
  useLayoutEffect(() => {
    activeNotificationsRuntimeOwner = runtimeOwner;
    return () => {
      if (activeNotificationsRuntimeOwner === runtimeOwner) activeNotificationsRuntimeOwner = null;
    };
  }, [runtimeOwner]);
  const sourceIsOperational = useCallback(
    (source: NotificationSource) => {
      const access = accessRef.current;
      return (
        ownsRuntime() &&
        access.runtimeReady &&
        access.foregroundSources.includes(source) &&
        notificationSourceCleanupSettled(notificationSourceLifecycles.getSnapshot(), access.loadedLifecycles, source)
      );
    },
    [ownsRuntime]
  );
  const privateAccessAllowedRef = useCommittedRef(privateAccessAllowed);
  const sessionEpochsRef = useCommittedRef(sessionEpochs);
  const [readBlocks] = useState(createNotificationReadBlocks);
  const blockedSources = useSyncExternalStore(readBlocks.subscribe, readBlocks.getSnapshot);
  const sessionsRef = useCommittedRef(sessions);
  const getReadBlock = useCallback(
    (source: NotificationSource) => {
      const block = readBlocks.getSnapshot().get(source);
      return sourceIsOperational(source) && block?.epoch === sessionEpochsRef.current[source] ? block.error : undefined;
    },
    [readBlocks, sessionEpochsRef, sourceIsOperational]
  );
  const clearReadBlock = useCallback(
    (source: NotificationSource, epoch: number) => {
      if (!readBlocks.clear(source, epoch)) return;
      const trace = beginDiagnosticTrace('source', 'notification-runtime', { source });
      finishDiagnosticTrace(trace, 'success', { source, state: 'read-resumed' });
    },
    [readBlocks]
  );
  const reportReadError = useCallback(
    (source: NotificationSource, error: SourceErrorInfo, epoch: number) => {
      if (
        epoch !== sessionEpochsRef.current[source] ||
        !sourceIsOperational(source) ||
        notificationReadAction(error) === 'retry' ||
        error.reason === 'private-access-stale'
      )
        return;
      if (!readBlocks.block(source, { epoch, error, verifiedAt: sessionsRef.current[source].lastVerifiedAt })) return;
      const trace = beginDiagnosticTrace('source', 'notification-runtime', { source });
      finishDiagnosticTrace(trace, 'blocked', {
        source,
        state: 'read-blocked',
        kind: error.kind,
        reason: normalizeDiagnosticReason(error.reason ?? error.message)
      });
    },
    [readBlocks, sessionEpochsRef, sessionsRef, sourceIsOperational]
  );
  useEffect(() => {
    for (const [source, block] of blockedSources) {
      const session = sessions[source];
      const reconciledLogin =
        notificationReadAction(block.error) === 'login' &&
        session.isLoggedIn &&
        !session.isVerifying &&
        !session.lastError &&
        session.lastVerifiedAt !== block.verifiedAt;
      if (
        (hasCommittedSourceSettings && !committedSources.includes(source)) ||
        sessionEpochs[source] !== block.epoch ||
        reconciledLogin
      ) {
        clearReadBlock(source, block.epoch);
      }
    }
  }, [blockedSources, clearReadBlock, committedSources, hasCommittedSourceSettings, sessionEpochs, sessions]);
  const readAccess = useMemo<NotificationAccessReader>(
    () => (source) =>
      readForegroundNotificationAccess({
        fetcher,
        session: sessions[source],
        source,
        userAgent:
          source === 'nodeseek' ? getNodeSeekUserAgent() : source === 'linuxdo' ? getLinuxDoUserAgent() : undefined
      }),
    [fetcher, getLinuxDoUserAgent, getNodeSeekUserAgent, sessions]
  );
  const readAccessRef = useCommittedRef(readAccess);
  const gateway = useMemo(
    () =>
      createNotificationGateway({
        onSessionExpired,
        privateAccessAllowed: (source, identityKey) =>
          privateAccessAllowedRef.current(source, identityKey, 'foreground-read'),
        privateWriteAllowed: (source, identityKey) =>
          privateAccessAllowedRef.current(source, identityKey, 'settled-session'),
        readAccess: (source) => readAccessRef.current(source),
        requestAccountRecheck,
        requestSessionEpoch: (source) => sessionEpochsRef.current[source],
        sourceAllowed: sourceIsOperational
      }),
    [
      onSessionExpired,
      privateAccessAllowedRef,
      readAccessRef,
      requestAccountRecheck,
      sessionEpochsRef,
      sourceIsOperational
    ]
  );
  const [state, setState] = useState(defaultNotificationState);
  const stateRef = useRef(state);
  const [identityWrites] = useState(() => new Map<NotificationSource, Promise<NotificationState>>());
  const backgroundErrorRef = useRef('');
  const joinedAndroidPermissionRequest = useRef<AndroidPermissionRequest | null>(null);
  const [foregroundDeliveries] = useState(createNotificationForegroundDeliveries);
  const snapshotResultRevisionRef = useRef(0);
  const [centerVisible, setCenterVisible]: [boolean, (visible: boolean) => void] = useState(false);
  const [backgroundError, setBackgroundError] = useState('');

  const commitState = useCallback((next: NotificationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    if (!ready || !ownsRuntime()) return;
    const cleared = notificationSources.filter(
      (source) =>
        sourceLifecycleSnapshot[source].phase === 'clean' &&
        sourceLifecycleSnapshot[source] !== loadedLifecycles[source]
    );
    if (!cleared.length) return;
    const beforeRead = stateRef.current.sources;
    let current = true;
    const canCommit = () =>
      current && ownsRuntime() && sourceLifecycleSnapshot === notificationSourceLifecycles.getSnapshot();
    void loadNotificationState()
      .then((stored) => {
        if (!canCommit()) return;
        const latest = stateRef.current;
        const sources = { ...latest.sources };
        for (const source of cleared) {
          sources[source] = sourceStateAfterRead(stored.sources[source], beforeRead[source], latest.sources[source]);
        }
        commitState({ ...latest, sources });
        setLoadedLifecycles(sourceLifecycleSnapshot);
      })
      .catch((error) => {
        if (!canCommit()) return;
        bootstrap.failedStorage();
        recordDiagnosticError('app', 'notification-cleanup', error);
      });
    return () => {
      current = false;
    };
  }, [bootstrap, commitState, loadedLifecycles, ownsRuntime, ready, sourceLifecycleSnapshot]);

  const dismissDisabledDigest = useCallback(
    (source: NotificationSource, sweep: boolean) =>
      digestDismissals.run(source, async () => {
        const current = await loadNotificationState();
        const { intentEnabled, identityKey, notificationIdentifier: identifier } = current.sources[source];
        if (current.globalEnabled && intentEnabled) return;
        if (sweep) await dismissSourceNotification(source, identifier, identityKey);
        else if (identifier) await dismissSourceNotificationExact(identifier);
        if (!identifier) return;
        const before = stateRef.current;
        const settled = await confirmDisabledNotificationDismissal(source, identityKey, identifier);
        const latest = stateRef.current;
        const previous = latest.sources[source];
        const persisted = settled.sources[source];
        if (
          ownsRuntime() &&
          latest.globalEnabled === before.globalEnabled &&
          previous === before.sources[source] &&
          previous.identityKey === persisted.identityKey &&
          previous.intentEnabled === persisted.intentEnabled &&
          previous.notificationIdentifier === identifier &&
          persisted.notificationIdentifier !== identifier
        )
          commitState({ ...latest, sources: { ...latest.sources, [source]: persisted } });
      }),
    [commitState, ownsRuntime]
  );

  const retryDisabledDigests = useCallback(() => {
    const state = stateRef.current;
    for (const source of notificationSources) {
      const value = state.sources[source];
      if (value.notificationIdentifier && (!state.globalEnabled || !value.intentEnabled)) {
        void dismissDisabledDigest(source, false).catch((error) =>
          recordDiagnosticError('source', 'notification-cleanup', error, { source })
        );
      }
    }
  }, [dismissDisabledDigest]);

  const deliveryIdentitiesRef = useRef<NotificationIdentities>({});
  const syncBackground = useCallback(async () => {
    if (!ownsRuntime() || !accessRef.current.runtimeReady) return;
    try {
      await syncNotificationBackgroundRegistration(
        notificationBackgroundRegistration(stateRef.current, bootstrap.granted, deliveryIdentitiesRef.current)
      );
      if (ownsRuntime() && backgroundErrorRef.current) {
        const trace = beginDiagnosticTrace('app', 'notification-runtime');
        finishDiagnosticTrace(trace, 'success', { state: 'recovered' });
        backgroundErrorRef.current = '';
        setBackgroundError('');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '后台任务设置失败';
      if (ownsRuntime() && backgroundErrorRef.current !== message) {
        backgroundErrorRef.current = message;
        setBackgroundError(message);
      }
    }
  }, [accessRef, bootstrap, ownsRuntime]);

  useEffect(() => () => foregroundDeliveries.invalidate(), [foregroundDeliveries]);

  const probePermission = useCallback(
    async (visitIsCurrent?: () => boolean) => {
      try {
        const granted = await notificationPermissionGranted();
        if (!ownsRuntime() || visitIsCurrent?.() === false) return;
        bootstrap.observedPermission(granted);
      } catch (error) {
        if (!ownsRuntime() || visitIsCurrent?.() === false) return;
        bootstrap.failedPermission();
        recordDiagnosticError('app', 'notification-permission', error);
      }
    },
    [bootstrap, ownsRuntime]
  );

  const publishPermissionRequestStarted = useCallback(() => {
    if (ownsRuntime() && !stateRef.current.androidPermissionRequestStarted) {
      commitState({ ...stateRef.current, androidPermissionRequestStarted: true });
    }
  }, [commitState, ownsRuntime]);

  const retryInitialization = useCallback(() => {
    if (bootstrap.pending) return bootstrap.pending;
    if (!ownsRuntime()) return Promise.resolve();
    const restore = async () => {
      if (bootstrap.restored) return;
      const trace = beginDiagnosticTrace('app', 'notification-runtime', { state: 'state-load' });
      try {
        const lifecycles = notificationSourceLifecycles.getSnapshot();
        const stored = await loadNotificationState();
        if (!ownsRuntime()) {
          finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
          return;
        }
        commitState(stored);
        setLoadedLifecycles(lifecycles);
        bootstrap.restoredStorage();
        finishDiagnosticTrace(trace, 'success', { isEnabled: stored.globalEnabled });
      } catch (error) {
        if (ownsRuntime()) bootstrap.failedStorage();
        finishDiagnosticTrace(trace, 'failure', { state: 'state-load', reason: normalizeDiagnosticReason(error) });
      }
    };
    return bootstrap.run(async () => {
      await Promise.all([restore(), probePermission()]);
    });
  }, [commitState, bootstrap, ownsRuntime, probePermission]);
  useEffect(() => {
    void retryInitialization();
  }, [retryInitialization]);

  useEffect(() => {
    const inherited = activeAndroidPermissionRequest;
    if (!inherited) return;
    let observing = true;
    const current = () => observing && ownsRuntime() && joinedAndroidPermissionRequest.current !== inherited;
    const initialized = bootstrap.pending;
    void (async () => {
      const marker = persistAndroidPermissionRequest(inherited);
      await settleAndroidPermissionRequest(inherited, marker);
      await initialized?.catch(() => undefined);
      if (!current() || !bootstrap.restored) return;
      if (await marker) publishPermissionRequestStarted();
      await probePermission(current);
    })();
    return () => {
      observing = false;
    };
  }, [bootstrap, ownsRuntime, probePermission, publishPermissionRequestStarted]);

  useEffect(() => {
    if (ready) retryDisabledDigests();
  }, [ready, retryDisabledDigests]);

  const nodeseekIdentity = notificationIdentity('nodeseek', sessions, state);
  const linuxdoIdentity = notificationIdentity('linuxdo', sessions, state);
  const yaohuoIdentity = notificationIdentity('yaohuo', sessions, state);
  const identityKeys = useMemo<NotificationIdentities>(
    () => ({
      nodeseek: nodeseekIdentity,
      linuxdo: linuxdoIdentity,
      yaohuo: yaohuoIdentity
    }),
    [linuxdoIdentity, nodeseekIdentity, yaohuoIdentity]
  );
  const identityKeysRef = useCommittedRef(identityKeys);
  const identitySignature = `${foregroundSourcesKey}:${foregroundSources
    .map((source) => identityKeys[source] || `${source}:none`)
    .join('|')}`;
  const observedSources: NotificationSource[] = [];
  const deliveryIdentities: NotificationIdentities = {};
  const readBlocked = (source: NotificationSource) => blockedSources.get(source)?.epoch === sessionEpochs[source];
  for (const source of availableSources) {
    const identity = identityKeys[source];
    if (!identity || sessions[source].identityTrust !== 'confirmed') continue;
    const blocked = readBlocked(source);
    // Registration follows SQLite even while an edit temporarily hides the foreground list.
    if (!blocked && privateAccessAllowed(source, identity, 'background-registration'))
      deliveryIdentities[source] = identity;
    // A paused Query must stay observed for the existing verification recovery.
    if (operationalSources.includes(source) && (blocked || privateAccessAllowed(source, identity, 'foreground-read')))
      observedSources.push(source);
  }
  useCommitRefValue(deliveryIdentitiesRef, deliveryIdentities);
  const { sources: activeNetworkSources } = useOrderedSources(observedSources);
  const activeSources = useMemo(
    () => visibleSources.filter((source) => activeNetworkSources.includes(source)),
    [activeNetworkSources, visibleSources]
  );
  const { eligibleSources, shouldRun: backgroundEnabled } = notificationBackgroundRegistration(
    state,
    permission === 'granted',
    deliveryIdentities
  );
  const eligibleSourcesKey = eligibleSources.join('|');

  const cleanSource = useCallback((source: NotificationSource, cancelled: Promise<void>) => {
    const previous = stateRef.current.sources[source];
    const { operation, started } = notificationSourceLifecycles.runCleanup(source, async () => {
      let failure = '无法结束之前的消息读取，请重试。';
      try {
        await cancelled;
        failure = '无法撤销之前的系统通知，请重试。';
        await dismissSourceNotification(source, previous.notificationIdentifier, previous.identityKey);
        failure = '无法清理之前的本地通知记录，请重试。';
        await clearNotificationSourceForContentDisable(source, {
          identityKey: previous.identityKey,
          identityGeneration: previous.identityGeneration ?? 0,
          deliveryGeneration: previous.deliveryGeneration ?? 0
        });
      } catch (cause) {
        throw new Error(failure, { cause });
      }
    });
    if (started)
      void operation.catch((error) => recordDiagnosticError('source', 'notification-cleanup', error, { source }));
    return operation;
  }, []);

  const sourceCleanupFailures: Partial<Record<NotificationSource, { message: string; retry(): Promise<void> }>> = {};
  for (const source of visibleSources) {
    const failure = sourceLifecycleSnapshot[source];
    if (failure.phase !== 'cleanup-failed') continue;
    const identity = identityKeys[source];
    const epoch = sessionEpochs[source];
    sourceCleanupFailures[source] = {
      message: failure.message,
      async retry() {
        if (
          !ownsRuntime() ||
          !accessRef.current.runtimeReady ||
          !accessRef.current.foregroundSources.includes(source) ||
          identityKeysRef.current[source] !== identity ||
          sessionEpochsRef.current[source] !== epoch ||
          notificationSourceLifecycles.getSnapshot()[source] !== failure
        )
          return;
        await cleanSource(
          source,
          appQueryClient.cancelQueries({ queryKey: forumQueryKeys.notifications(source) })
        ).catch(() => undefined);
      }
    };
  }

  useLayoutEffect(() => {
    if (!ownsRuntime()) return;
    const previous = accessRef.current;
    accessRef.current = {
      runtimeReady,
      hasCommittedSourceSettings,
      committedSources,
      foregroundSources,
      disableCounts: hasCommittedSourceSettings ? disableCounts : previous.disableCounts,
      loadedLifecycles,
      identitySignature
    };
    if (!hasCommittedSourceSettings) return;
    // A disabled source on disk still needs cleanup on launch. A later disable and re-enable may share a render.
    const previouslySaved = previous.hasCommittedSourceSettings ? previous.committedSources : notificationSources;
    const revoked = notificationSources.filter(
      (source) =>
        (previouslySaved.includes(source) && !committedSources.includes(source)) ||
        (disableCounts[source] ?? 0) > (previous.disableCounts[source] ?? 0)
    );
    notificationSourceLifecycles.markCleaning(revoked);
    if (!runtimeReady) return;

    const prior = previous.runtimeReady ? previous.foregroundSources : notificationSources;
    const lifecycles = notificationSourceLifecycles.getSnapshot();
    const sourcesToClean = notificationSources.filter((source) => {
      const { phase } = lifecycles[source];
      return (
        phase === 'cleanup-required' ||
        (phase === 'cleanup-failed' &&
          (!previous.runtimeReady || (!prior.includes(source) && foregroundSources.includes(source))))
      );
    });
    const sourcesToCancel = notificationSources.filter(
      (source) => sourcesToClean.includes(source) || (prior.includes(source) && !foregroundSources.includes(source))
    );
    if (!sourcesToCancel.length) return;
    const cancelPreviousQueries = async () => {
      const previousAggregate =
        previous.runtimeReady && prior.some((source) => sourcesToCancel.includes(source))
          ? notificationQueries('all', ({ identityKey }) => identityKey === previous.identitySignature)
          : undefined;
      await Promise.all([
        ...sourcesToCancel.map((source) =>
          appQueryClient.cancelQueries({ queryKey: forumQueryKeys.notifications(source) })
        ),
        ...(previousAggregate ? [appQueryClient.cancelQueries(previousAggregate)] : [])
      ]);
      if (ownsRuntime()) {
        for (const source of sourcesToCancel) {
          if (!sourceIsOperational(source))
            appQueryClient.removeQueries({ queryKey: forumQueryKeys.notifications(source) });
        }
        if (
          previousAggregate &&
          (accessRef.current.identitySignature !== previous.identitySignature ||
            prior.some((source) => !sourceIsOperational(source)))
        )
          appQueryClient.removeQueries(previousAggregate);
      }
    };
    const cancelled = cancelPreviousQueries();
    void cancelled.catch((error) => recordDiagnosticError('app', 'notification-cleanup', error));
    for (const source of sourcesToClean) void cleanSource(source, cancelled);
  }, [
    cleanSource,
    committedSources,
    hasCommittedSourceSettings,
    disableCounts,
    foregroundSources,
    identitySignature,
    loadedLifecycles,
    ownsRuntime,
    runtimeReady,
    sourceIsOperational
  ]);

  useEffect(() => {
    if (!runtimeReady) return;
    let current = true;
    const reconcile = async (source: NotificationSource) => {
      const pending = identityWrites.get(source);
      let before = stateRef.current.sources[source];
      let previous = before;
      if (pending) {
        // A superseded native write can finish even though its render never published it.
        await pending.catch(() => undefined);
        if (!current) return;
        before = stateRef.current.sources[source];
        const saved = (await loadNotificationState()).sources[source];
        if (!current) return;
        previous = sourceStateAfterRead(saved, before, stateRef.current.sources[source]);
      }
      const nextIdentity = identityKeys[source];
      let next = previous;
      if (previous.identityKey !== nextIdentity) {
        await dismissSourceNotification(source, previous.notificationIdentifier, previous.identityKey);
        if (!current) return;
        before = stateRef.current.sources[source];
        const write = resetNotificationSourceIdentity(source, nextIdentity);
        identityWrites.set(source, write);
        next = (await write).sources[source];
        if (!current) return;
      } else if (!pending) {
        return;
      }

      const state = stateRef.current;
      const latest = sourceStateAfterRead(next, before, state.sources[source]);
      if (latest !== state.sources[source]) commitState({ ...state, sources: { ...state.sources, [source]: latest } });
      identityWrites.delete(source);
      appQueryClient.removeQueries(
        notificationQueries(
          source,
          ({ identityKey, snapshot }) => !snapshot && (!nextIdentity || identityKey !== nextIdentity)
        )
      );
      appQueryClient.removeQueries(notificationQueries('all', ({ identityKey }) => identityKey !== identitySignature));
      await syncBackground();
    };

    for (const source of operationalSources) {
      void reconcile(source).catch((error) =>
        recordDiagnosticError('source', 'notification-identity', error, { source })
      );
    }
    return () => {
      current = false;
    };
  }, [
    appActive,
    commitState,
    identityWrites,
    operationalSources,
    identityKeys,
    identitySignature,
    runtimeReady,
    syncBackground
  ]);

  useEffect(() => {
    if (runtimeReady) void syncBackground();
  }, [eligibleSourcesKey, permission, runtimeReady, syncBackground]);
  const remoteQueryEnabled = runtimeReady && remoteReady && appActive;
  const { sources: snapshotSources } = useOrderedSources(
    activeNetworkSources.filter((source) => state.sources[source].identityKey === identityKeys[source])
  );
  const snapshotQueries = useQueries({
    queries: snapshotSources.map((source) => {
      const identityKey = identityKeys[source]!;
      const epoch = sessionEpochs[source];
      const paused = readBlocked(source);
      return {
        queryKey: forumQueryKeys.notificationSnapshot({ source, identityKey, sessionEpoch: epoch }),
        enabled: remoteQueryEnabled,
        // Each revision owns the exact lifecycle object captured when its read started.
        structuralSharing: false,
        staleTime: 0,
        refetchOnMount: paused ? false : ('always' as const),
        refetchInterval: paused ? false : centerVisible ? 60_000 : 300_000,
        refetchIntervalInBackground: false,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          const blocked = getReadBlock(source);
          if (blocked) throw blocked;
          try {
            const scope = readNotificationDeliveryScope(stateRef.current, source);
            const delivery =
              scope?.identityKey === identityKey
                ? {
                    ...scope,
                    source,
                    epoch,
                    generation: foregroundDeliveries.generation,
                    lifecycle: notificationSourceLifecycles.getSnapshot()[source]
                  }
                : undefined;
            return {
              owner: runtimeOwner,
              revision: ++snapshotResultRevisionRef.current,
              identityKey,
              epoch,
              delivery,
              snapshot: await gateway.readUnreadSnapshot(source, {
                expectedIdentityKey: identityKey,
                expectedSessionEpoch: epoch,
                includeDeliveryRows: Boolean(
                  delivery &&
                  bootstrap.granted &&
                  privateAccessAllowedRef.current(source, identityKey, 'settled-session')
                ),
                signal
              })
            };
          } catch (error) {
            reportReadError(source, sourceErrorFromUnknown(source, error), epoch);
            throw error;
          }
        }
      };
    })
  });
  const snapshotsRef = useCommittedRef({
    queries: snapshotQueries,
    sources: snapshotSources,
    enabled: remoteQueryEnabled
  });
  const ownsSnapshot = useCallback(
    (source: NotificationSource, identityKey: string, epoch: number) =>
      sourceIsOperational(source) &&
      identityKeysRef.current[source] === identityKey &&
      sessionEpochsRef.current[source] === epoch,
    [sourceIsOperational, identityKeysRef, sessionEpochsRef]
  );
  useLayoutEffect(() => {
    foregroundDeliveries.invalidate();
  }, [remoteQueryEnabled, foregroundDeliveries]);
  const refetchSnapshots = useCallback(
    async (target?: NotificationSnapshotTarget, options?: { ifStale?: boolean }) => {
      const snapshots = snapshotsRef.current;
      if (!ownsRuntime() || !snapshots.enabled) return [];
      const generation = foregroundDeliveries.generation;
      const reads = snapshots.sources.flatMap((source, index) => {
        const identityKey = identityKeysRef.current[source];
        const epoch = sessionEpochsRef.current[source];
        const query = snapshots.queries[index];
        if (!identityKey || !query) return [];
        if (target && (source !== target.source || identityKey !== target.identityKey || epoch !== target.sessionEpoch))
          return [];
        if (options?.ifStale) {
          const state = appQueryClient.getQueryState(
            forumQueryKeys.notificationSnapshot({ source, identityKey, sessionEpoch: epoch })
          );
          if (
            state &&
            (state.fetchStatus !== 'idle' ||
              (state.status === 'success' &&
                query.data?.snapshot.total === 0 &&
                !state.isInvalidated &&
                Date.now() - state.dataUpdatedAt < 15_000))
          )
            return [];
        }
        return [{ source, identityKey, epoch, lifecycle: notificationSourceLifecycles.getSnapshot()[source], query }];
      });
      // Initial loads otherwise share the pre-write promise, even with cancelRefetch.
      if (!options?.ifStale) {
        await Promise.all(
          reads.map(({ source, identityKey, epoch }) =>
            appQueryClient.cancelQueries({
              queryKey: forumQueryKeys.notificationSnapshot({ source, identityKey, sessionEpoch: epoch }),
              exact: true
            })
          )
        );
      }
      if (foregroundDeliveries.generation !== generation) return [];
      return Promise.all(
        reads.flatMap(({ source, identityKey, epoch, lifecycle, query }) =>
          snapshotsRef.current.enabled &&
          ownsSnapshot(source, identityKey, epoch) &&
          notificationSourceLifecycles.getSnapshot()[source] === lifecycle
            ? [query.refetch({ cancelRefetch: !options?.ifStale })]
            : []
        )
      );
    },
    [foregroundDeliveries, identityKeysRef, sessionEpochsRef, ownsRuntime, ownsSnapshot, snapshotsRef]
  );

  const runForegroundDelivery = useCallback(
    (jobs: readonly ForegroundDelivery[]): void => {
      const currentJob = (job: ForegroundDelivery) => {
        if (job.snapshotWindow) {
          const query = appQueryClient.getQueryState<{ owner: symbol; revision: number }>(
            forumQueryKeys.notificationSnapshot({
              source: job.source,
              identityKey: job.identityKey,
              sessionEpoch: job.epoch
            })
          );
          if (
            query?.fetchStatus !== 'idle' ||
            query.status !== 'success' ||
            query.isInvalidated ||
            query.data?.owner !== runtimeOwner ||
            query.data.revision !== job.snapshotWindow.revision
          )
            return false;
        }
        return (
          snapshotsRef.current.enabled &&
          foregroundDeliveries.generation === job.generation &&
          bootstrap.granted &&
          notificationDeliveryAllowed(stateRef.current, job.source, job) &&
          ownsSnapshot(job.source, job.identityKey, job.epoch) &&
          notificationSourceLifecycles.getSnapshot()[job.source] === job.lifecycle &&
          !getReadBlock(job.source) &&
          privateAccessAllowedRef.current(job.source, job.identityKey, 'settled-session')
        );
      };
      for (const job of jobs) if (currentJob(job)) foregroundDeliveries.enqueue(job);
      foregroundDeliveries.drain(
        async (batch) => {
          const sources = [...batch.values()].filter(currentJob).map((job) => job.source);
          if (!sources.length) return;
          let deliverySettlement: Promise<void> | undefined;
          await runNotificationBackgroundWorker({
            sources,
            flow: 'foreground',
            foregroundRows: (source) => batch.get(source)?.snapshotWindow?.rows,
            captureDeliverySettlement: (settlement) => {
              deliverySettlement = settlement;
            },
            sourceAllowed: async (source) => {
              const access = accessRef.current;
              return access.hasCommittedSourceSettings && ownsRuntime()
                ? access.committedSources.includes(source)
                : null;
            },
            privateAccessAllowed: async (source, identityKey) => {
              const job = batch.get(source);
              return Boolean(job && job.identityKey === identityKey && currentJob(job));
            },
            network: {
              restoreProxy: async () => undefined,
              probeAccess: async (source, signal) => ({ ...(await readAccessRef.current(source)), signal }),
              listPage: (source, access, signal, cursor, limit) =>
                notificationAdapters[source].listPage({
                  ...access,
                  signal,
                  cursor,
                  limit
                })
            },
            get chat() {
              return {
                reader: notificationAdapters.linuxdo.chatDelivery,
                remember: notificationWorkerStore.rememberChatDeliveryWork
              };
            },
            store: notificationWorkerStore,
            system: notificationWorkerSystem
          }).catch((error) => recordDiagnosticError('app', 'notification-worker', error));
          await deliverySettlement;
        },
        (error) => recordDiagnosticError('app', 'notification-worker', error)
      );
    },
    [
      accessRef,
      bootstrap,
      foregroundDeliveries,
      getReadBlock,
      ownsRuntime,
      ownsSnapshot,
      privateAccessAllowedRef,
      readAccessRef,
      runtimeOwner,
      snapshotsRef
    ]
  );

  const [handledSnapshotUpdates] = useState(() => new Map<string, number>());
  const snapshotCommitKey = snapshotQueries
    .map((query, index) => {
      const source = snapshotSources[index]!;
      const revision = query.data?.owner === runtimeOwner ? query.data.revision : 0;
      return `${source}:${revision}:${deliveryIdentities[source] || ''}`;
    })
    .join('|');
  useEffect(() => {
    const deliveries: ForegroundDelivery[] = [];
    const writes = snapshotSources.flatMap((source, index) => {
      const result = snapshotsRef.current.queries[index]?.data;
      // The shared Query cache can outlive this runtime and its request sequence.
      if (result?.owner !== runtimeOwner) return [];
      const { epoch, identityKey, revision, snapshot } = result;
      const canCommit = () =>
        ownsSnapshot(source, identityKey, epoch) &&
        privateAccessAllowedRef.current(source, identityKey, 'settled-session');
      if (!canCommit()) return [];
      const handledKey = `${source}\u0000${identityKey}`;
      if (handledSnapshotUpdates.get(handledKey) === revision) return [];
      handledSnapshotUpdates.set(handledKey, revision);
      if (result.delivery) {
        deliveries.push({
          ...result.delivery,
          ...(snapshot.deliveryRows ? { snapshotWindow: { revision, rows: snapshot.deliveryRows } } : {})
        });
      }
      return [
        recordNotificationSnapshot(source, identityKey, snapshot.total, snapshot.checkedAt, canCommit)
          .then((saved) => {
            const current = stateRef.current;
            const previous = current.sources[source];
            const persisted = saved.sources[source];
            if (
              canCommit() &&
              previous.identityKey === identityKey &&
              persisted.identityKey === identityKey &&
              persisted.unreadCount === snapshot.total &&
              previous.unreadCount !== snapshot.total
            ) {
              commitState({
                ...current,
                sources: { ...current.sources, [source]: { ...previous, unreadCount: snapshot.total } }
              });
            }
          })
          .catch((error) => {
            recordDiagnosticError('source', 'notification-snapshot', error, { source });
            throw error;
          })
      ];
    });
    if (writes.length) void Promise.allSettled(writes).then(() => runForegroundDelivery(deliveries));
  }, [
    commitState,
    handledSnapshotUpdates,
    ownsSnapshot,
    privateAccessAllowedRef,
    runForegroundDelivery,
    runtimeOwner,
    snapshotCommitKey,
    snapshotSources,
    snapshotsRef
  ]);

  const currentSnapshots: Partial<Record<NotificationSource, { checkedAt: string; total: number }>> = {};
  snapshotSources.forEach((source, index) => {
    const snapshot = snapshotQueries[index]?.data?.snapshot;
    if (snapshot) currentSnapshots[source] = snapshot;
  });

  const unreadTotal = operationalSources.reduce((total, source) => {
    const snapshot = currentSnapshots[source];
    if (snapshot) return total + snapshot.total;
    const persisted = state.sources[source];
    return total + (persisted.identityKey === identityKeys[source] ? persisted.unreadCount || 0 : 0);
  }, 0);

  useEffect(() => {
    const wasActive = previousAppActiveRef.current;
    previousAppActiveRef.current = appActive;
    if (!appActive || wasActive) return;
    retryDisabledDigests();
    let current = true;
    void (async () => {
      await bootstrap.pending?.catch(() => undefined);
      if (!current || !ownsRuntime() || !accessRef.current.runtimeReady) return;
      await bootstrap.run(() => probePermission(() => current && ownsRuntime()));
      if (current && ownsRuntime()) await syncBackground();
    })();
    return () => {
      current = false;
    };
  }, [accessRef, appActive, syncBackground, bootstrap, ownsRuntime, probePermission, retryDisabledDigests]);

  const onNavigationReady = useNotificationNavigation({
    openSource,
    ownsRuntime,
    ready: runtimeReady,
    sourceIsOperational
  });

  const runAndroidPermissionRequest = useCallback(async (): Promise<'completed' | 'failed' | 'invalidated'> => {
    const active = () => ownsRuntime() && stateRef.current.globalEnabled;
    while (bootstrap.pending) {
      await bootstrap.pending.catch(() => undefined);
      if (!active()) return 'invalidated';
    }
    if (!active()) return 'invalidated';
    if (!activeAndroidPermissionRequest && (bootstrap.granted || stateRef.current.androidPermissionRequestStarted)) {
      return 'completed';
    }
    const requestNative = async (): Promise<'completed' | 'failed' | 'invalidated'> => {
      try {
        if (!activeAndroidPermissionRequest) {
          await ensureMessageNotificationChannel();
          if (!active()) return 'invalidated';
        }
        if (!activeAndroidPermissionRequest) {
          // A replacement may have loaded its snapshot before the previous request marked storage.
          const latest = await loadNotificationState();
          if (!active()) return 'invalidated';
          if (!activeAndroidPermissionRequest && latest.androidPermissionRequestStarted) {
            publishPermissionRequestStarted();
            await probePermission();
            return 'completed';
          }
          if (!activeAndroidPermissionRequest && !bootstrap.granted) startAndroidPermissionRequest();
        }
      } catch (error) {
        if (!active()) return 'invalidated';
        bootstrap.failedPermission();
        recordDiagnosticError('app', 'notification-permission', error);
        return 'failed';
      }
      const request = activeAndroidPermissionRequest;
      if (!request) return 'completed';
      if (!active()) return 'invalidated';
      joinedAndroidPermissionRequest.current = request;
      const marker = persistAndroidPermissionRequest(request);
      void marker.then((saved) => {
        if (saved) publishPermissionRequestStarted();
      });
      const system = await settleAndroidPermissionRequest(request, marker);
      if (!active()) return 'invalidated';
      if (system.status === 'fulfilled') {
        bootstrap.observedPermission(system.value);
        return 'completed';
      }
      bootstrap.failedPermission();
      recordDiagnosticError('app', 'notification-permission', system.reason);
      return 'failed';
    };
    let result: Awaited<ReturnType<typeof requestNative>> = 'completed';
    await bootstrap.run(async () => {
      result = await requestNative();
    });
    return active() ? result : 'invalidated';
  }, [bootstrap, ownsRuntime, probePermission, publishPermissionRequestStarted]);

  const syncEnabledNotifications = useCallback(
    async (requestAndroid: boolean): Promise<NotificationOperationOutcome> => {
      const result = requestAndroid ? await runAndroidPermissionRequest() : 'completed';
      if (!ownsRuntime() || (requestAndroid && (result === 'invalidated' || !stateRef.current.globalEnabled))) {
        return { status: 'invalidated' };
      }
      await syncBackground();
      if (!ownsRuntime() || !stateRef.current.globalEnabled) return { status: 'invalidated' };
      void refetchSnapshots();
      return result === 'failed' || bootstrap.getSnapshot().permission === 'unavailable'
        ? { status: 'permission-read-failed' }
        : { status: 'completed', granted: bootstrap.granted };
    },
    [bootstrap, ownsRuntime, refetchSnapshots, runAndroidPermissionRequest, syncBackground]
  );

  const requestPermission = useCallback(async (): Promise<NotificationOperationOutcome> => {
    if (!accessRef.current.runtimeReady) throw new Error('通知存储尚未恢复，请先重试初始化');
    if (!ownsRuntime() || !stateRef.current.globalEnabled) return { status: 'invalidated' };
    return syncEnabledNotifications(true);
  }, [accessRef, ownsRuntime, syncEnabledNotifications]);

  const setGlobalEnabled = useCallback(
    async (enabled: boolean): Promise<NotificationOperationOutcome> => {
      if (!accessRef.current.runtimeReady) throw new Error('通知存储尚未恢复，请先重试初始化');
      if (!ownsRuntime()) return { status: 'invalidated' };
      const next = await setGlobalNotificationIntent(enabled);
      if (!ownsRuntime()) return { status: 'invalidated' };
      commitState(next);
      if (enabled) return syncEnabledNotifications(!next.androidPermissionRequestStarted && !bootstrap.granted);
      await syncBackground();
      if (!ownsRuntime()) return { status: 'invalidated' };
      const settled = await Promise.allSettled(
        notificationSources.map((source) => dismissDisabledDigest(source, true))
      );
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      return ownsRuntime() ? { status: 'completed', granted: bootstrap.granted } : { status: 'invalidated' };
    },
    [accessRef, bootstrap, commitState, dismissDisabledDigest, ownsRuntime, syncBackground, syncEnabledNotifications]
  );

  const setSourceEnabled = useCallback(
    async (source: NotificationSource, enabled: boolean) => {
      if (!accessRef.current.runtimeReady) throw new Error('通知存储尚未恢复，请先重试初始化');
      if (!ownsRuntime()) return;
      const next = await setSourceNotificationIntent(source, enabled);
      if (!ownsRuntime()) return;
      commitState(next);
      await syncBackground();
      if (!ownsRuntime()) return;
      if (!enabled) {
        await dismissDisabledDigest(source, true);
      }
      if (enabled && ownsRuntime()) void refetchSnapshots();
    },
    [accessRef, commitState, ownsRuntime, refetchSnapshots, syncBackground, dismissDisabledDigest]
  );

  return {
    clearReadBlock,
    sourceCleanupFailures,
    getReadBlock,
    reportReadError,
    sessionEpochs,
    activeSources,
    backgroundEnabled,
    backgroundError,
    initializationError:
      storage === 'failed'
        ? '通知存储读取失败，请重试；原设置和通知记录已保留。'
        : permission === 'unavailable'
          ? '系统通知权限读取失败，请重试；站内消息仍可使用。'
          : '',
    retryInitialization,
    gateway,
    identityKeys,
    identitySignature,
    visibleNotificationSources: visibleSources,
    permission,
    ready: runtimeReady,
    sessions,
    state,
    unreadTotal,
    openSystemSettings: openNotificationSystemSettings,
    onNavigationReady,
    refreshSnapshots: refetchSnapshots,
    requestPermission,
    setCenterVisible,
    setGlobalEnabled,
    setSourceEnabled
  };
}

export type NotificationsRuntimeValue = ReturnType<typeof useNotificationsRuntime>;
