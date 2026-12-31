import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQueries, useQueryClient, type QueryClient, type QueryObserverResult } from '@tanstack/react-query';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { confirmedAccountIdentityKey, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type {
  NotificationSessionAccess,
  AccountReconcileResult,
  RequestAccountRecheck
} from '@/domain/session/sessionContracts';
import type { Fetcher } from '@/platform/network/request';
import { forumWrites } from '@/forum/forumWrites';
import { forumQueryKeys, notificationQueries } from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import {
  notificationSourceLifecycles as registry,
  notificationSourceCleanupSettled
} from '@/platform/notifications/notificationSourceLifecycle';
import {
  clearNotificationSourceForContentDisable,
  confirmDisabledNotificationDismissal,
  defaultNotificationState,
  loadNotificationState,
  markAndroidNotificationPermissionRequestStarted,
  notificationBackgroundRegistration,
  notificationDeliveryAllowed,
  notificationWorkerStore,
  readNotificationDeliveryScope,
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
import { notificationAdapters } from '@/sources/notificationAdapters';
import { createNotificationGateway, readForegroundNotificationAccess } from '@/sources/notificationGateway';
import type { NotificationAdapterAccess } from '@/sources/notificationAdapter';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import { createNotificationBootstrap, type NotificationPermissionState } from './notificationBootstrap';
import { createNotificationForegroundDeliveries, type ForegroundDelivery } from './notificationForegroundDeliveries';
import { createNotificationReadBlocks, notificationReadAction } from './notificationReadBlocks';
import { createNotificationNavigation } from './notificationOpenIntent';

type BySource<T> = Partial<Record<NotificationSource, T>>;
type Input = {
  appActive: boolean;
  hasCommittedSourceSettings: boolean;
  visibleNotificationSources: readonly NotificationSource[];
  persistedNotificationAccess: { enabled: readonly NotificationSource[]; disableCounts: BySource<number> };
  fetcher: Fetcher;
  getReadRouteSignal?: Parameters<typeof createNotificationGateway>[0]['getReadRouteSignal'];
  checkRestoredAccount: (source: NotificationSource) => Promise<AccountReconcileResult> | undefined;
  getLinuxDoUserAgent: () => string;
  getNodeSeekUserAgent: () => string;
  onSessionExpired: (source: NotificationSource, requestSessionEpoch: number) => void;
  notify: (message: string) => void;
  openSource: (source: NotificationSource, receipt: string) => boolean;
  privateAccessAllowed: (source: NotificationSource, identityKey: string, access: NotificationSessionAccess) => boolean;
  requestAccountRecheck: RequestAccountRecheck;
  remoteReady: boolean;
  sessionsReady: boolean;
  sessionEpochs: ForumSessionEpochs;
  sessions: SiteSessionViewModels;
};
export type NotificationOperationOutcome = NotificationPermissionState | 'invalidated';
type Target = Parameters<typeof forumQueryKeys.notificationSnapshot>[0];
type Registry = ReturnType<typeof registry.getSnapshot>;
type Blocks = ReturnType<ReturnType<typeof createNotificationReadBlocks>['getSnapshot']>;
type StoreView = { state: NotificationState; loaded: Registry };
type Snapshot = {
  revision: number;
  identityKey: string;
  delivery: ForegroundDelivery | undefined;
  snapshot: Awaited<ReturnType<ReturnType<typeof createNotificationGateway>['readUnreadSnapshot']>>;
};

function currentBlock(input: Input, blocks: Blocks, source: NotificationSource) {
  const block = blocks.get(source);
  if (block?.epoch !== input.sessionEpochs[source]) return;
  const session = input.sessions[source];
  if (session.hasConfirmedAccount && session.lastVerifiedAt !== block.verifiedAt) return;
  return block.error;
}

function project(
  input: Input,
  storage: StoreView,
  lifecycle: Registry,
  blocks: Blocks,
  restored: boolean,
  permission: NotificationPermissionState
) {
  const { state, loaded } = storage;
  const { visibleNotificationSources, persistedNotificationAccess, sessions, sessionEpochs } = input;
  const ready = input.hasCommittedSourceSettings && restored;
  const identityKeys: BySource<string> = {};
  const readBlocks: BySource<SourceErrorInfo> = {};
  const background: BySource<string> = {};
  const readable = new Set<NotificationSource>();
  const targets: Target[] = [];
  const committed = persistedNotificationAccess.enabled;
  for (const source of notificationSources) {
    if (!committed.includes(source)) continue;
    const session = sessions[source];
    const saved = state.sources[source].identityKey;
    const identity = session.identityTrust === 'unknown' ? saved : confirmedAccountIdentityKey(session);
    if (identity) identityKeys[source] = identity;
    const blocked = currentBlock(input, blocks, source);
    if (blocked) readBlocks[source] = blocked;
    if (!ready || !input.sessionsReady || !identity || !notificationSourceCleanupSettled(lifecycle, loaded, source))
      continue;
    if (!blocked && identity === saved && input.privateAccessAllowed(source, identity, 'background-registration'))
      background[source] = identity;
    if (!visibleNotificationSources.includes(source) || !session.hasConfirmedAccount) continue;
    if (!blocked && !input.privateAccessAllowed(source, identity, 'foreground-read')) continue;
    readable.add(source);
    if (!blocked && identity === saved && input.appActive && input.remoteReady)
      targets.push({ source, identityKey: identity, sessionEpoch: sessionEpochs[source] });
  }
  const signature = notificationSources
    .filter((source) => committed.includes(source))
    .map((source) => source + ':' + (identityKeys[source] ?? ''))
    .join('|');
  const registration = notificationBackgroundRegistration(state, permission === 'granted', background);
  const pendingSession =
    !input.sessionsReady &&
    permission === 'granted' &&
    state.globalEnabled &&
    committed.some((s) => state.sources[s].intentEnabled);
  return {
    ready,
    identityKeys,
    readBlocks,
    identitySignature: signature,
    activeSources: visibleNotificationSources.filter((s) => readable.has(s)),
    targets,
    registration: ready && permission !== 'checking' && !pendingSession ? registration : undefined
  };
}

// A replacement root can mount before the old one unmounts. Only the latest
// inbox may consume a native response or publish the shared permission result.
let activeInbox: symbol | undefined;
// The next inbox must read after any preference write already admitted by its predecessor.
let pendingPreference: Promise<NotificationState> | undefined;
async function savePreference(write: Promise<NotificationState>) {
  pendingPreference = write;
  try {
    return await write;
  } finally {
    if (pendingPreference === write) pendingPreference = undefined;
  }
}

type Prompt = { system?: Promise<boolean | undefined>; marker: Promise<boolean> };
let prompt: Prompt | 'retry-marker' | undefined;

function systemRequest(): Prompt {
  if (prompt && prompt !== 'retry-marker') return prompt;
  const system = prompt === 'retry-marker' ? undefined : requestNotificationPermission().catch(() => undefined);
  const marker = markAndroidNotificationPermissionRequestStarted().then(
    () => true,
    () => false
  );
  const operation = { system, marker };
  prompt = operation;
  // A replacement may adopt the pending dialog, but never a past permission result.
  void (async () => {
    const granted = await system;
    prompt = { marker };
    prompt = (await marker) || (system && granted === undefined) ? undefined : 'retry-marker';
  })();
  return operation;
}

type Background = { backgroundEnabled: boolean; backgroundError: string };

function createInbox(
  initial: Input,
  client: QueryClient,
  storage: { readonly current: StoreView },
  publish: (view: StoreView) => void,
  setBackground: (value: (before: Background) => Background) => void
) {
  const token = Symbol('inbox');
  const alive = () => activeInbox === token;
  let input = initial;
  const bootstrap = createNotificationBootstrap();
  const blocks = createNotificationReadBlocks();
  const deliveries = createNotificationForegroundDeliveries();
  const open = createNotificationNavigation({
    ready: () => alive() && input.hasCommittedSourceSettings,
    available: (source) =>
      input.visibleNotificationSources.includes(source) && input.persistedNotificationAccess.enabled.includes(source),
    open: (source, receipt) => {
      const opened = input.openSource(source, receipt);
      if (opened) revisit(source);
      return opened;
    },
    notify: (message) => input.notify(message)
  });
  const projection = () =>
    project(
      input,
      storage.current,
      registry.getSnapshot(),
      blocks.getSnapshot(),
      bootstrap.restored,
      bootstrap.getSnapshot().permission
    );
  const enabled = (s: NotificationSource) =>
    input.hasCommittedSourceSettings && input.persistedNotificationAccess.enabled.includes(s);
  function apply(state: NotificationState, loaded = storage.current.loaded) {
    if (!alive()) return;
    publish({ state, loaded });
  }
  async function reload() {
    if (pendingPreference) await pendingPreference.catch(() => undefined);
    const before = storage.current;
    const loaded = registry.getSnapshot();
    const next = await loadNotificationState();
    if (before === storage.current) apply(next, loaded);
    else if (alive() && storage.current.loaded !== loaded) await reload();
  }

  function failure(error: unknown) {
    recordDiagnosticError('app', 'notification-runtime', error);
  }

  let storageRead: Promise<void> | undefined;
  function restoreStorage() {
    storageRead ??= reload()
      .then(() => {
        if (alive()) bootstrap.restoredStorage();
      })
      .catch((error) => {
        failure(error);
        if (alive()) bootstrap.failedStorage();
      })
      .finally(() => {
        storageRead = undefined;
      });
    return storageRead;
  }

  let lastRegistration: { key: string; failed: boolean } | undefined;
  async function sync() {
    const registration = projection().registration;
    if (!registration || !alive()) return;
    const key = JSON.stringify([storage.current.state.globalEnabled, registration]);
    if (lastRegistration?.key === key) return;
    const attempt = { key, failed: false };
    lastRegistration = attempt;
    try {
      await syncNotificationBackgroundRegistration(registration);
      if (alive() && lastRegistration === attempt)
        setBackground((before) =>
          before.backgroundEnabled === registration.shouldRun && !before.backgroundError
            ? before
            : { backgroundEnabled: registration.shouldRun, backgroundError: '' }
        );
    } catch (error) {
      attempt.failed = true;
      failure(error);
      if (alive() && lastRegistration === attempt)
        setBackground(() => ({ backgroundEnabled: false, backgroundError: '后台通知设置失败，请重试。' }));
    }
  }
  let pendingPermission: Promise<boolean | undefined> | undefined;
  function observePermission(granted: boolean | undefined) {
    pendingPermission = undefined;
    if (granted === undefined) bootstrap.failedPermission();
    else bootstrap.observedPermission(granted);
  }
  async function probePermission() {
    if (pendingPermission) return pendingPermission;
    const probe = notificationPermissionGranted().catch(() => undefined);
    pendingPermission = probe;
    const granted = await probe;
    if (alive() && pendingPermission === probe) observePermission(granted);
  }
  function permissionOutcome(): NotificationOperationOutcome {
    return alive() ? bootstrap.getSnapshot().permission : 'invalidated';
  }
  async function settlePrompt(operation: Prompt, mode: 'request' | 'restore'): Promise<NotificationOperationOutcome> {
    const granted = await operation.system;
    // A new inbox probes the OS for itself. A dialog left open in the previous
    // inbox can still grant access, but its failure cannot revoke that fresh observation.
    const observation = mode === 'request' || granted ? operation.system : undefined;
    if (observation) pendingPermission = observation;
    const saved = await operation.marker;
    if (storageRead) await storageRead;
    if (!alive()) return 'invalidated';
    if (saved && !storage.current.state.androidPermissionRequestStarted)
      apply({ ...storage.current.state, androidPermissionRequestStarted: true });
    if (observation && pendingPermission === observation) observePermission(granted);
    await sync();
    return permissionOutcome();
  }
  let permissionRequest: Promise<NotificationOperationOutcome> | undefined;
  function requestPermission() {
    return (permissionRequest ??= preparePermissionRequest().finally(() => {
      permissionRequest = undefined;
    }));
  }
  async function preparePermissionRequest(): Promise<NotificationOperationOutcome> {
    if (!alive()) return 'invalidated';
    if (!prompt) {
      if (
        !storage.current.state.globalEnabled ||
        storage.current.state.androidPermissionRequestStarted ||
        bootstrap.granted
      )
        return permissionOutcome();
      try {
        await ensureMessageNotificationChannel();
      } catch (error) {
        failure(error);
        if (!alive()) return 'invalidated';
        observePermission(undefined);
        return permissionOutcome();
      }
      const latest = pendingPreference
        ? await pendingPreference.catch(() => storage.current.state)
        : storage.current.state;
      if (!alive() || !bootstrap.restored) return 'invalidated';
      if (!latest.globalEnabled || latest.androidPermissionRequestStarted || bootstrap.granted)
        return permissionOutcome();
    }
    return settlePrompt(systemRequest(), 'request');
  }
  async function retryInitialization() {
    if (!alive()) return;
    // Retry only a failure that predates this initialization, never one caused by it.
    const retry = lastRegistration?.failed ? lastRegistration : undefined;
    const storage = bootstrap.getSnapshot().storage === 'restored' ? undefined : restoreStorage();
    if (prompt) void settlePrompt(systemRequest(), 'restore');
    await Promise.all([storage, probePermission()]);
    if (retry && retry === lastRegistration) {
      lastRegistration = undefined;
      await sync();
    }
  }

  async function dismiss(source: NotificationSource, saved: NotificationState, exact = false) {
    const { identityKey, notificationIdentifier: id } = saved.sources[source];
    if (!id) return;
    if (exact) await dismissSourceNotificationExact(id);
    else await dismissSourceNotification(source, id, identityKey);
    apply(await confirmDisabledNotificationDismissal(source, identityKey, id));
  }
  function checkRestored() {
    if (!alive() || !bootstrap.restored) throw new Error('通知存储尚未就绪');
  }
  async function setGlobalEnabled(enable: boolean): Promise<NotificationOperationOutcome> {
    checkRestored();
    const next = await savePreference(setGlobalNotificationIntent(enable));
    if (!alive()) return 'invalidated';
    apply(next);
    if (enable && !next.androidPermissionRequestStarted && !bootstrap.granted) return requestPermission();
    await sync();
    if (!enable && alive()) await Promise.all(notificationSources.map((source) => dismiss(source, next)));
    return permissionOutcome();
  }
  async function setSourceEnabled(source: NotificationSource, enable: boolean) {
    checkRestored();
    const next = await savePreference(setSourceNotificationIntent(source, enable));
    if (!alive()) return;
    apply(next);
    await sync();
    if (!enable && alive()) await dismiss(source, next);
  }

  const getReadBlock = (source: NotificationSource) => currentBlock(input, blocks.getSnapshot(), source);
  function reportReadError(source: NotificationSource, error: SourceErrorInfo, epoch: number) {
    if (!alive() || input.sessionEpochs[source] !== epoch || notificationReadAction(error) === 'retry') return;
    blocks.block(source, { epoch, error, verifiedAt: input.sessions[source].lastVerifiedAt });
  }
  const clearReadBlock = (source: NotificationSource, epoch: number) => {
    blocks.clear(source, epoch);
  };

  function readAccess(source: NotificationSource): NotificationAdapterAccess {
    return readForegroundNotificationAccess({
      source,
      session: input.sessions[source],
      fetcher: input.fetcher,
      userAgent:
        source === 'linuxdo'
          ? input.getLinuxDoUserAgent()
          : source === 'nodeseek'
            ? input.getNodeSeekUserAgent()
            : undefined
    });
  }
  const gateway = createNotificationGateway({
    sourceAllowed: (source) =>
      alive() &&
      enabled(source) &&
      input.visibleNotificationSources.includes(source) &&
      registry.getSnapshot()[source].phase === 'clean',
    readAccess,
    getReadRouteSignal: input.getReadRouteSignal,
    requestSessionEpoch: (source) => input.sessionEpochs[source],
    privateAccessAllowed: (source, key) => input.privateAccessAllowed(source, key, 'foreground-read'),
    privateWriteAllowed: (source, key) => input.privateAccessAllowed(source, key, 'settled-session'),
    onSessionExpired: (...args) => input.onSessionExpired(...args),
    requestAccountRecheck: (...args) => input.requestAccountRecheck(...args)
  });

  function remove(source: NotificationSource | 'all', identity?: string, includeSnapshots = false) {
    const filter = notificationQueries(
      source,
      (owner) =>
        (includeSnapshots || !owner.snapshot) && (!identity || !owner.identityKey || owner.identityKey === identity)
    );
    void client.cancelQueries(filter);
    client.removeQueries(filter);
  }
  function cleanup(source: NotificationSource) {
    const saved = storage.current.state.sources[source];
    return registry.runCleanup(source, async () => {
      await dismissSourceNotification(source, saved.notificationIdentifier, saved.identityKey);
      const next = await clearNotificationSourceForContentDisable(source, {
        identityKey: saved.identityKey,
        deliveryGeneration: saved.deliveryGeneration ?? 0,
        identityGeneration: saved.identityGeneration
      });
      apply(next);
    }).operation;
  }
  function cleanupFailures(lifecycle: Registry) {
    const failures: BySource<{ message: string; retry: () => Promise<void> }> = {};
    for (const source of notificationSources) {
      const status = lifecycle[source];
      if (status.phase === 'cleanup-failed')
        failures[source] = {
          message: status.message,
          async retry() {
            if (alive() && registry.getSnapshot()[source] === status) await cleanup(source);
          }
        };
    }
    return failures;
  }
  type Reconcile = { identity: string | undefined; epoch: number; phase: 'pending' | 'failed' };
  const reconciling = new Map<NotificationSource, Reconcile>();
  async function reconcile(source: NotificationSource, identity: string | undefined, epoch: number) {
    const previous = reconciling.get(source);
    if (previous && previous.identity === identity && previous.epoch === epoch) return;
    const saved = storage.current.state.sources[source];
    if (identity === saved.identityKey) {
      reconciling.delete(source);
      return;
    }
    const attempt: Reconcile = { identity, epoch, phase: 'pending' };
    reconciling.set(source, attempt);
    const foreground = input.appActive;
    const current = () =>
      alive() &&
      reconciling.get(source) === attempt &&
      enabled(source) &&
      registry.getSnapshot()[source].phase === 'clean';
    try {
      if (saved.identityKey) await dismissSourceNotification(source, saved.notificationIdentifier, saved.identityKey);
      if (!current()) return;
      const next = await resetNotificationSourceIdentity(source, identity);
      if (current() && input.appActive === foreground) apply(next);
      else if (alive()) await reload();
    } catch (error) {
      attempt.phase = 'failed';
      failure(error);
    } finally {
      if (attempt.phase === 'pending' && reconciling.get(source) === attempt) reconciling.delete(source);
    }
  }

  let committed: Input['persistedNotificationAccess'] | undefined;
  let lastIdentity: Pick<ReturnType<typeof projection>, 'identityKeys' | 'identitySignature'> | undefined;
  const restoredChecks: BySource<number> = {};
  function update(next: Input) {
    const resumed = !input.appActive && next.appActive;
    const lostFocus = input.appActive && !next.appActive;
    input = next;
    if (!alive()) return;
    if (lostFocus || !input.hasCommittedSourceSettings) deliveries.invalidate();
    if (resumed) {
      pendingPermission = undefined;
      // The headless task can finish while the foreground inbox stays mounted.
      if (bootstrap.getSnapshot().storage === 'restored' && storage.current.state.globalEnabled) void restoreStorage();
      void retryInitialization();
    }
    if (!bootstrap.restored || !input.hasCommittedSourceSettings) return;

    const previous = committed;
    committed = input.persistedNotificationAccess;
    const lifecycle = registry.getSnapshot();
    const scan = projection();
    const disabled = notificationSources.filter((s) => {
      const row = storage.current.state.sources[s];
      return previous
        ? (previous.enabled.includes(s) && !enabled(s)) ||
            (committed!.disableCounts[s] ?? 0) > (previous.disableCounts[s] ?? 0)
        : !enabled(s) &&
            !!(
              row.baselineReady ||
              row.backgroundCheck ||
              row.notificationIdentifier ||
              row.unreadCount !== undefined ||
              row.deliveredIds.length
            );
    });
    open.revoke(disabled);
    if (lastIdentity && (disabled.length || lastIdentity.identitySignature !== scan.identitySignature))
      remove('all', lastIdentity.identitySignature);
    for (const source of notificationSources) {
      const earlier = lastIdentity?.identityKeys[source];
      if (disabled.includes(source)) remove(source, undefined, true);
      else if (earlier && earlier !== scan.identityKeys[source]) remove(source, earlier);
    }
    lastIdentity = scan;
    for (const source of disabled) reconciling.delete(source);
    if (disabled.length) registry.markCleaning(disabled);
    for (const source of notificationSources) {
      const status = lifecycle[source];
      if (
        disabled.includes(source) ||
        status.phase === 'cleanup-required' ||
        (status.phase === 'cleanup-failed' && enabled(source) && (!previous?.enabled.includes(source) || resumed))
      ) {
        void cleanup(source).catch(failure);
        continue;
      }
      if (!enabled(source) || status.phase !== 'clean') continue;
      const saved = storage.current.state.sources[source];
      if (
        (!previous || resumed) &&
        (!storage.current.state.globalEnabled || !saved.intentEnabled) &&
        saved.notificationIdentifier
      )
        void dismiss(source, storage.current.state, true).catch(failure);
      const session = input.sessions[source];
      const epoch = input.sessionEpochs[source];
      if (
        session.restoredAccountPending &&
        input.remoteReady &&
        input.appActive &&
        input.sessionsReady &&
        input.visibleNotificationSources.includes(source)
      ) {
        if (restoredChecks[source] !== epoch) {
          const check = input.checkRestoredAccount(source);
          if (check) {
            restoredChecks[source] = epoch;
            void check.catch(failure);
          }
        }
      } else delete restoredChecks[source];
      if (
        !input.sessionsReady ||
        session.identityTrust === 'unknown' ||
        session.restoreFailed ||
        session.logoutPending ||
        session.handoffPending
      )
        continue;
      if (resumed && reconciling.get(source)?.phase === 'failed') reconciling.delete(source);
      void reconcile(source, scan.identityKeys[source], epoch);
    }
    if (
      (bootstrap.getSnapshot().storage !== 'reload-failed' ||
        committed.enabled.some((source) => !previous?.enabled.includes(source))) &&
      notificationSources.some(
        (source) =>
          lifecycle[source].phase === 'clean' &&
          !notificationSourceCleanupSettled(lifecycle, storage.current.loaded, source)
      )
    )
      void restoreStorage();
    void sync();
  }

  const latest = new Map<NotificationSource, number>();
  function matchesTarget(a: Target, b: Target) {
    return a.source === b.source && a.identityKey === b.identityKey && a.sessionEpoch === b.sessionEpoch;
  }
  function eligible(source: NotificationSource, identityKey: string) {
    return (
      alive() &&
      input.appActive &&
      input.remoteReady &&
      enabled(source) &&
      input.visibleNotificationSources.includes(source) &&
      bootstrap.granted &&
      !getReadBlock(source) &&
      input.privateAccessAllowed(source, identityKey, 'settled-session')
    );
  }
  function current(job: ForegroundDelivery) {
    const { source, identityKey, epoch, generation, lifecycle, snapshotWindow } = job;
    return (
      eligible(source, identityKey) &&
      epoch === input.sessionEpochs[source] &&
      generation === deliveries.generation &&
      lifecycle === registry.getSnapshot()[source] &&
      notificationDeliveryAllowed(storage.current.state, source, job) &&
      (!snapshotWindow || snapshotWindow.revision === latest.get(source))
    );
  }
  async function deliver(batch: ReadonlyMap<NotificationSource, ForegroundDelivery>) {
    const sources = [...batch.values()].filter(current).map((job) => job.source);
    if (!sources.length) return;
    const settlements: Promise<void>[] = [];
    const allowed = (source: NotificationSource, key: string) => {
      const job = batch.get(source);
      return !!job && job.identityKey === key && current(job);
    };
    await runNotificationBackgroundWorker<NotificationAdapterAccess>({
      flow: 'foreground',
      sources,
      sourceAllowed: async (source) => enabled(source),
      candidateCurrent: async (source, key) => allowed(source, key),
      foregroundSnapshot: (source) => batch.get(source)?.snapshotWindow?.snapshot,
      store: notificationWorkerStore,
      system: notificationWorkerSystem,
      network: {
        restoreProxy: async () => {},
        probeAccess: async (source, signal, assertCurrent) => {
          await assertCurrent();
          const access = readAccess(source);
          return allowed(source, access.identityKey) ? { ...access, signal } : null;
        },
        // 读取绑定本轮身份。回包时是否仍可投递由 worker 的 candidateCurrent 判定。
        listPage: (source, access, signal, cursor, limit) =>
          notificationAdapters[source].listPage({ ...access, cursor, limit, signal })
      },
      chat: {
        reader: notificationAdapters.linuxdo.chatDelivery,
        remember: notificationWorkerStore.rememberChatDeliveryWork
      },
      captureDeliverySettlement: (settlement) => settlements.push(settlement)
    });
    await Promise.allSettled(settlements);
  }

  async function persist(source: NotificationSource, result: Snapshot, valid: () => boolean) {
    const { snapshot, identityKey, delivery, revision } = result;
    if (snapshot.total !== undefined) {
      try {
        const next = await recordNotificationSnapshot(source, identityKey, snapshot.total, snapshot.checkedAt, valid);
        if (valid()) apply(next);
      } catch (error) {
        failure(error);
      }
    }
    if (!valid() || !delivery || (!snapshot.deliveryRows && snapshot.hasUnread)) return;
    const snapshotWindow =
      source === 'nodeseek' || snapshot.deliveryRows || snapshot.deliveryChatDirectory
        ? { revision, snapshot }
        : undefined;
    const job = { ...delivery, snapshotWindow };
    if (!current(job)) return;
    deliveries.enqueue(job);
    deliveries.drain(deliver, failure);
  }

  function deliveryScope(source: NotificationSource, identityKey: string) {
    const scope = readNotificationDeliveryScope(storage.current.state, source);
    return scope?.identityKey === identityKey && eligible(source, identityKey) ? scope : undefined;
  }

  async function read({ source, identityKey, sessionEpoch: epoch }: Target, signal: AbortSignal): Promise<Snapshot> {
    const lifecycle = registry.getSnapshot()[source];
    const generation = deliveries.generation;
    const scope = deliveryScope(source, identityKey);
    const delivery = scope ? { ...scope, source, epoch, lifecycle, generation } : undefined;
    const valid = () =>
      !signal.aborted &&
      alive() &&
      generation === deliveries.generation &&
      lifecycle === registry.getSnapshot()[source] &&
      input.sessionEpochs[source] === epoch &&
      enabled(source) &&
      input.visibleNotificationSources.includes(source) &&
      input.privateAccessAllowed(source, identityKey, 'foreground-read');
    try {
      const snapshot = await gateway.readUnreadSnapshot(source, {
        expectedIdentityKey: identityKey,
        expectedSessionEpoch: epoch,
        includeDeliveryRows: !!delivery,
        signal
      });
      const revision = (latest.get(source) ?? 0) + 1;
      const result = { snapshot, delivery, revision, identityKey };
      if (valid()) {
        latest.set(source, revision);
        void persist(source, result, () => valid() && latest.get(source) === revision);
      }
      return result;
    } catch (error) {
      if (valid()) reportReadError(source, sourceErrorFromUnknown(source, error), epoch);
      throw error;
    }
  }

  type Watch = {
    target: Target;
    result: QueryObserverResult<Snapshot>;
    deliveryGeneration?: number;
    manual?: Promise<QueryObserverResult<Snapshot> | undefined>;
  };
  let watches: Watch[] = [];
  function watch(targets: Target[], results: QueryObserverResult<Snapshot>[]) {
    const previous = watches;
    watches = targets.map((target, i) => {
      const deliveryGeneration = deliveryScope(target.source, target.identityKey)?.deliveryGeneration;
      const same = previous.find((item) => matchesTarget(item.target, target));
      if (same && same.deliveryGeneration === deliveryGeneration) {
        same.result = results[i]!;
        return same;
      }
      return { target, result: results[i]!, deliveryGeneration };
    });
    for (const { target, deliveryGeneration } of watches) {
      const before = previous.find((item) => matchesTarget(item.target, target));
      if (before && deliveryGeneration !== undefined && before.deliveryGeneration !== deliveryGeneration)
        void refreshSnapshots(target);
    }
  }
  function recentZero(target: Target) {
    const state = client.getQueryState<Snapshot>(forumQueryKeys.notificationSnapshot(target));
    if (state?.status !== 'success' || state.isInvalidated || state.data?.snapshot.total !== 0) return false;
    const age = Date.now() - state.dataUpdatedAt;
    if (age < 0 || age >= 15_000 || storage.current.state.sources[target.source].chat?.pending.length) return false;
    for (const mark of forumWrites(client, target).marks.values())
      if (mark.phase === 'pending' || mark.phase === 'retryable') return false;
    return true;
  }
  function revisit(notification?: NotificationSource) {
    if (!alive()) return;
    const active = projection().targets;
    for (const { target, result } of watches) {
      if (!active.some((current) => matchesTarget(current, target))) continue;
      if (notification ? notification !== target.source : recentZero(target)) continue;
      void result.refetch({ cancelRefetch: false });
    }
  }
  async function freshSnapshot({ target, result }: Watch) {
    const generation = deliveries.generation;
    const lifecycle = registry.getSnapshot()[target.source];
    await client.cancelQueries({ queryKey: forumQueryKeys.notificationSnapshot(target), exact: true });
    if (!alive() || generation !== deliveries.generation || lifecycle !== registry.getSnapshot()[target.source]) return;
    if (!projection().targets.some((site) => matchesTarget(site, target))) return;
    return result.refetch();
  }
  async function refreshSnapshots(target?: Target) {
    if (!alive()) return [];
    const refresh = target ? watches.filter(({ target: t }) => matchesTarget(target, t)) : watches;
    const results = await Promise.all(
      refresh.map((watch) => {
        // A receipt or delivery change requires a new read even during a manual refresh.
        if (target) {
          watch.manual = undefined;
          return freshSnapshot(watch);
        }
        if (watch.manual) return watch.manual;
        const manual = freshSnapshot(watch).finally(() => {
          if (watch.manual === manual) watch.manual = undefined;
        });
        watch.manual = manual;
        return manual;
      })
    );
    return results.filter((result) => result !== undefined);
  }
  function mount() {
    activeInbox = token;
    return () => {
      if (alive()) activeInbox = undefined;
      deliveries.invalidate();
      reconciling.clear();
    };
  }
  return {
    bootstrap,
    blocks,
    mount,
    update,
    open,
    cleanupFailures,
    read,
    watch,
    revisit,
    service: {
      gateway,
      getReadBlock,
      reportReadError,
      clearReadBlock,
      retryInitialization,
      refreshSnapshots,
      openSystemSettings: openNotificationSystemSettings,
      onNavigationReady: open.onNavigationReady,
      notificationOpen: open.notificationOpen,
      requestPermission,
      setGlobalEnabled,
      setSourceEnabled
    }
  };
}

export function useNotificationsRuntime(input: Input) {
  const client = useQueryClient();
  const [storage, currentStorage, publish] = useImmediateState<StoreView>(() => ({
    state: defaultNotificationState(),
    loaded: registry.getSnapshot()
  }));
  const [background, setBackground] = useState({ backgroundEnabled: false, backgroundError: '' });
  const [centerVisible, setCenterVisible] = useState(false);
  const [inbox] = useState(() => createInbox(input, client, currentStorage, publish, setBackground));
  const { bootstrap, blocks, open } = inbox;
  const status = useSyncExternalStore(bootstrap.subscribe, bootstrap.getSnapshot);
  const errors = useSyncExternalStore(blocks.subscribe, blocks.getSnapshot);
  const lifecycle = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const projection = project(input, storage, lifecycle, errors, bootstrap.restored, status.permission);
  const { targets, identityKeys, identitySignature, activeSources, ready } = projection;
  useLayoutEffect(() => inbox.mount(), [inbox]);
  // Revoke delivery for the previous account before any observers run.
  useLayoutEffect(() => inbox.update(input));
  useEffect(() => {
    void inbox.service.retryInitialization();
  }, [inbox]);
  useEffect(() => {
    if (input.hasCommittedSourceSettings) return open.listen();
  }, [input.hasCommittedSourceSettings, open]);
  const results = useQueries({
    queries: targets.map((target) => ({
      queryKey: forumQueryKeys.notificationSnapshot(target),
      queryFn: ({ signal }: { signal: AbortSignal }) => inbox.read(target, signal),
      refetchOnMount: 'always' as const,
      refetchInterval: centerVisible ? 60_000 : 300_000,
      refetchOnWindowFocus: false,
      retry: false
    }))
  });
  useEffect(() => inbox.watch(targets, results), [inbox, targets, results]);
  useEffect(() => {
    if (centerVisible) inbox.revisit();
  }, [centerVisible, inbox]);
  const { state } = storage;
  const hasUnreadNotifications = activeSources.some((source) => {
    const result = results[targets.findIndex((t) => t.source === source)]?.data?.snapshot;
    if (result?.hasUnread) return true;
    if (result?.total !== undefined) return result.total > 0;
    const saved = state.sources[source];
    return saved.identityKey === identityKeys[source] && (saved.unreadCount ?? 0) > 0;
  });
  const initializationError =
    status.storage === 'failed' || status.storage === 'reload-failed'
      ? '通知存储读取失败，请重试。'
      : status.permission === 'unavailable'
        ? '系统通知权限读取失败，请重试；站内消息仍可使用。'
        : '';
  return {
    ...inbox.service,
    ...background,
    state,
    ready,
    initializationError,
    permission: status.permission,
    sessions: input.sessions,
    sessionEpochs: input.sessionEpochs,
    identityKeys: useStableQueryValue(identityKeys),
    identitySignature,
    activeSources: useStableQueryValue(activeSources),
    visibleNotificationSources: useStableQueryValue([...input.visibleNotificationSources]),
    // Rendering subscribes to the projection. In-flight requests check getReadBlock at launch and commit.
    readBlocks: useStableQueryValue(projection.readBlocks),
    sourceCleanupFailures: useMemo(() => inbox.cleanupFailures(lifecycle), [inbox, lifecycle]),
    setCenterVisible,
    hasUnreadNotifications
  };
}

export type NotificationsRuntimeValue = ReturnType<typeof useNotificationsRuntime>;
