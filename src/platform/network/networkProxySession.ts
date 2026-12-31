import { AppState, DeviceEventEmitter } from 'react-native';
import { buildProxyApplyFingerprint } from '@/domain/network/proxyScope';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { BrowserFallbackPolicy } from './browserFetchIntent';
import { applyForegroundNetworkProxy, registerAppNetworkProxy } from './networkProxyAuthority';
import { RequestCanceledError, RequestTimeoutError, withAbortableTimeout } from './request';
import { errorMessage } from './errors';
import { customDohServices, type DohOptions } from './dohSettings';
import {
  activeNetworkProxyProfile,
  activeNetworkRoute,
  createEmptyNetworkProxyState,
  createNetworkProxyProfile,
  editNetworkProxyProfiles,
  InvalidSavedNetworkProxyStateError,
  loadNetworkProxyState,
  needsVpnConfirmation,
  networkMode,
  networkProxyAdmission,
  networkProxySummary,
  NETWORK_UNCONFIRMED_MESSAGE,
  normalizeDohUrl,
  readSystemNetwork,
  SYSTEM_NETWORK_TIMEOUT_MS,
  type SystemNetwork,
  saveNetworkProxyState,
  validateNetworkProxyProfile,
  waitForPendingWebView,
  type NetworkMode,
  type NetworkProxyProfile,
  type NetworkProxyState,
  type ProfileEdit
} from './networkProxy';

type Confirmation = { settings: NetworkProxyState; mode: NetworkMode };
type Connection =
  | { kind: 'loading'; confirmed?: Confirmation }
  | { kind: 'applying'; settled: Promise<unknown>; confirmed?: Confirmation }
  | { kind: 'disabled' | 'applied'; reads: AbortController }
  | { kind: 'failed'; cause: 'storage' | 'damaged' | 'unapplied' | 'apply'; error: string; confirmed?: Confirmation };

type Change =
  | ProfileEdit
  | {
      kind: 'mode';
      mode: NetworkMode;
      endpoint?: string;
      forceDoh: boolean;
      options?: DohOptions;
      trace: DiagnosticTrace;
      reset?: Connection;
    }
  | {
      kind: 'rollback';
      expected: NetworkProxyState;
      previous: NetworkProxyState;
      previousFailure?: Extract<Connection, { kind: 'failed' }>['cause'];
    };

export type NetworkReads = {
  signal: () => Promise<AbortSignal>;
  allowWebViewFallback: BrowserFallbackPolicy;
};

export type CurrentNetworkProxyStatus = {
  mode: NetworkMode;
  networkType?: SystemNetwork['type'];
  applyKind: Connection['kind'];
  blockMessage: string;
};

const NETWORK_PROXY_LOAD_TIMEOUT_MS = 3_000;
const NETWORK_PROXY_RUNTIME_ENDED_MESSAGE = '代理运行时已结束';
const DAMAGED_CONFIGURATION_MESSAGE =
  '代理配置读取失败，保存的配置已损坏。请在“更多 → 网络设置”中选择“跟随系统”重置配置。';
let proxyPersistenceQueue: Promise<void> = Promise.resolve();

function createProxyOwner() {
  const controller = new AbortController();
  let latestNetworkRead: ReturnType<typeof readSystemNetwork>;
  let observation: { settled: Promise<void>; resolve: () => void } | undefined;
  // A child may ask for permission before the parent's first layout effect.
  const { promise: loaded, resolve: finishStartup } = Promise.withResolvers<void>();
  return {
    signal: controller.signal,
    loaded,
    finishStartup,
    get networkConfirmation() {
      return observation?.settled;
    },
    observeNetwork(receive: (network?: SystemNetwork) => void) {
      if (controller.signal.aborted) return;
      // Notifications replace the result we need, never the deadline for this round.
      if (!observation) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const settled = withAbortableTimeout(promise, {
          signal: controller.signal,
          timeoutMs: SYSTEM_NETWORK_TIMEOUT_MS
        }).catch(() => {
          if (controller.signal.aborted || observation?.settled !== settled) return;
          observation = undefined;
          receive({ type: 'unknown' });
        });
        observation = { settled, resolve };
      }
      const round = observation;
      const check = readSystemNetwork();
      latestNetworkRead = check;
      void check.then((network) => {
        if (controller.signal.aborted || latestNetworkRead !== check) return;
        // A valid result can still restore the route after the shared deadline.
        observation = undefined;
        receive(network);
        round.resolve();
      });
      return round.settled;
    },
    assertActive() {
      if (controller.signal.aborted) throw new Error(NETWORK_PROXY_RUNTIME_ENDED_MESSAGE);
    },
    retire() {
      controller.abort();
      finishStartup();
    }
  };
}
type ProxyOwner = ReturnType<typeof createProxyOwner>;

function readPersistedProxyState() {
  return withAbortableTimeout(
    async (signal) => {
      await proxyPersistenceQueue;
      if (signal.aborted) throw new RequestTimeoutError();
      return loadNetworkProxyState();
    },
    { timeoutMs: NETWORK_PROXY_LOAD_TIMEOUT_MS }
  );
}

function persistNetworkProxyState(state: NetworkProxyState, owner: ProxyOwner) {
  const task = proxyPersistenceQueue.then(() => {
    owner.assertActive();
    return saveNetworkProxyState(state);
  });
  proxyPersistenceQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

function diagnosticProxyState(state: NetworkProxyState) {
  const profile = activeNetworkProxyProfile(state);
  return {
    hasProxy: Boolean(profile),
    isEnabled: state.enabled,
    ...(profile ? { protocol: profile.protocol } : {})
  };
}

function networkProxyApplyKey(state: NetworkProxyState, systemNetwork?: string) {
  const route = activeNetworkRoute(state, systemNetwork);
  if (route === undefined) return undefined;
  return route?.protocol === 'doh' ? JSON.stringify(route) : buildProxyApplyFingerprint(route);
}

function storageFailure(connection: Connection) {
  return connection.kind === 'failed' && (connection.cause === 'storage' || connection.cause === 'damaged')
    ? connection
    : undefined;
}

// Saved profiles can change without restarting a route. Only an unsettled or failed
// connection needs to remember the last settings the native side confirmed.
function snapshotOf(proxyState: NetworkProxyState, connection: Connection, systemNetwork?: SystemNetwork) {
  const applyStatus = connection.kind;
  const applyError = connection.kind === 'failed' ? connection.error : '';
  const mode = networkMode(proxyState, systemNetwork?.type);
  const confirmed = 'reads' in connection ? { settings: proxyState, mode } : connection.confirmed;
  const confirmedState = confirmed?.settings;
  const effectiveMode = confirmed?.mode;
  const admission = networkProxyAdmission(proxyState, applyStatus, applyError, systemNetwork?.type);
  return {
    systemNetwork,
    mode,
    confirmed,
    connection,
    admission,
    view: {
      readSignal: 'reads' in connection ? connection.reads.signal : undefined,
      // No default network is distinct from older bridges that cannot report one.
      availableNetwork:
        'reads' in connection && systemNetwork?.type !== 'offline'
          ? (systemNetwork?.identity ?? systemNetwork?.type)
          : null,
      proxyState,
      applyStatus,
      applyError,
      confirmedState,
      effectiveMode,
      systemNetwork,
      loaded: applyStatus !== 'loading',
      activeProfile: activeNetworkProxyProfile(proxyState),
      summary: networkProxySummary(confirmedState ?? proxyState, applyError, effectiveMode),
      canResetDamagedConfiguration: connection.kind === 'failed' && connection.cause === 'damaged',
      webViewBlockMessage: admission.message
    }
  };
}

function nextSettings(current: NetworkProxyState, change: Change) {
  if (change.kind === 'rollback') return current === change.expected ? change.previous : current;
  if (change.kind !== 'mode') return editNetworkProxyProfiles(current, change);
  const { mode } = change;
  if (mode === 'proxy' && !activeNetworkProxyProfile(current)) throw new Error('请先选择一个代理。');
  const dohUrl = mode === 'doh' ? normalizeDohUrl(change.endpoint) : undefined;
  const forceDoh = mode === 'doh' && change.forceDoh;
  const { echUrl, dohServices, presetSeeds } = change.options ?? current;
  if (
    networkMode(current) === mode &&
    current.dohUrl === dohUrl &&
    !!current.forceDoh === forceDoh &&
    current.echUrl === echUrl &&
    current.presetSeeds === presetSeeds &&
    current.dohServices === dohServices
  )
    return current;
  const services = !change.options && current.dohUrl !== dohUrl ? customDohServices(current) : dohServices;
  return {
    ...current,
    enabled: mode === 'proxy',
    dohUrl,
    forceDoh: forceDoh || undefined,
    echUrl,
    presetSeeds,
    dohServices: services
  };
}

export function createNetworkProxySession(notify: (message: string) => void) {
  const listeners = createListenerSet();
  // A mode choice owns its rollback. Profile edits can be saved while native work is pending.
  const modes = createKeyedSerialRunner<null>('after-reaction');
  const saves = createKeyedSerialRunner<null>();
  let owner = createProxyOwner();
  let bootstrapRead: Promise<NetworkProxyState> | undefined;
  let snapshot = snapshotOf(createEmptyNetworkProxyState(), { kind: 'loading' });

  function currentOwner() {
    owner.assertActive();
    return owner;
  }

  function publish(
    settings: NetworkProxyState,
    connection: Connection = snapshot.connection,
    systemNetwork = snapshot.systemNetwork
  ) {
    const previous = snapshot.connection;
    snapshot = snapshotOf(settings, connection, systemNetwork);
    if (previous !== connection && 'reads' in previous) previous.reads.abort();
    listeners.notify();
  }

  function apply(
    active: ProxyOwner,
    settings: NetworkProxyState,
    {
      parentTrace,
      systemNetwork = snapshot.systemNetwork,
      automatic
    }: {
      parentTrace?: DiagnosticTrace;
      systemNetwork?: SystemNetwork;
      automatic?: 'start' | 'resume';
    } = {}
  ) {
    const route = activeNetworkRoute(settings, systemNetwork?.type);
    const needsNetwork = route === undefined;
    const trace = parentTrace ?? beginDiagnosticTrace('proxy', 'apply', diagnosticProxyState(settings));
    const { confirmed } = snapshot;
    const isCurrent = (connection: Connection) => !active.signal.aborted && snapshot.connection === connection;
    function publishFailure(error: unknown) {
      const failure: Connection = {
        kind: 'failed',
        cause: 'apply',
        error: errorMessage(error),
        confirmed
      };
      publish(snapshot.view.proxyState, failure);
      if (!automatic || !isCurrent(failure)) return;
      notify(failure.error);
      // Startup and automatic route changes may resume once. A newer route or
      // manual choice retires both the waiting operation and its notifications.
      if (automatic === 'start')
        void waitForPendingWebView(error)?.then(
          (ready) => {
            if (ready && isCurrent(failure)) void apply(active, snapshot.view.proxyState, { automatic: 'resume' });
          },
          (cause) => {
            if (isCurrent(failure)) notify(errorMessage(cause));
          }
        );
    }
    if (!needsNetwork) markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'start' });
    const request = needsNetwork
      ? Promise.reject(new Error(NETWORK_UNCONFIRMED_MESSAGE))
      : applyForegroundNetworkProxy(route, active.assertActive);
    const task = request
      .then(() => {
        const status = route ? 'applied' : 'disabled';
        if (isCurrent(operation)) publish(snapshot.view.proxyState, { kind: status, reads: new AbortController() });
        markDiagnosticStage(trace, 'apply', { channel: 'native', state: status });
        if (!parentTrace) finishDiagnosticTrace(trace, 'success', { state: status });
        return status;
      })
      .catch((error) => {
        if (isCurrent(operation)) publishFailure(error);
        const reason = normalizeDiagnosticReason(error);
        if (needsNetwork) markDiagnosticStage(trace, 'guard', { state: 'failed', reason });
        else markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'failed', reason });
        if (!parentTrace) finishDiagnosticTrace(trace, 'failure', { state: 'failed', reason });
        throw error;
      });
    const operation: Connection = { kind: 'applying', settled: task.catch(() => undefined), confirmed };
    publish(settings, operation, systemNetwork);
    return task;
  }

  function updateSystemNetwork(active: ProxyOwner, network?: SystemNetwork) {
    if (active.signal.aborted || !network?.type) return;
    const previous = snapshot.systemNetwork;
    if (network.type === previous?.type && network.identity === previous.identity) return;
    const { proxyState } = snapshot.view;
    const { connection } = snapshot;
    if (
      networkProxyApplyKey(proxyState, previous?.type) === networkProxyApplyKey(proxyState, network.type) ||
      connection.kind === 'loading' ||
      (connection.kind === 'failed' && connection.cause === 'unapplied')
    ) {
      publish(proxyState, connection, network);
      return;
    }
    // Route changes share the same admission gate and cancellation as an explicit mode change.
    void apply(active, proxyState, { systemNetwork: network, automatic: 'start' });
  }

  // Opening or editing saved profiles cannot authorize a route, even on a network change.
  function stageSettings(settings: NetworkProxyState) {
    publish(settings, {
      kind: 'failed',
      cause: 'unapplied',
      error: '已读取保存的设置，请确认网络模式后恢复连接。',
      confirmed: snapshot.confirmed
    });
    return settings;
  }

  async function restore(active: ProxyOwner, read: Promise<NetworkProxyState>, intent: 'startup' | 'edit') {
    const trace = beginDiagnosticTrace('proxy', 'load');
    let settings: NetworkProxyState;
    try {
      settings = await read;
    } catch (error) {
      if (active.signal.aborted) return finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
      const damaged = error instanceof InvalidSavedNetworkProxyStateError;
      const timedOut = error instanceof RequestTimeoutError;
      const message = damaged
        ? DAMAGED_CONFIGURATION_MESSAGE
        : `代理配置读取${timedOut ? '超时' : '失败'}，已阻止网络请求，请在“更多 → 网络设置”中重新选择网络模式。`;
      publish(createEmptyNetworkProxyState(), {
        kind: 'failed',
        cause: damaged ? 'damaged' : 'storage',
        error: message,
        confirmed: snapshot.confirmed
      });
      if (intent === 'startup') notify(message);
      markDiagnosticStage(trace, 'persist', { store: 'secure-store', state: 'failure' });
      finishDiagnosticTrace(trace, 'failure', { reason: timedOut ? 'timeout' : 'storage_error' });
      return;
    }
    if (active.signal.aborted) return finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
    const fields = diagnosticProxyState(settings);
    markDiagnosticStage(trace, 'persist', { store: 'secure-store', ...fields });
    finishDiagnosticTrace(trace, 'success', fields);
    if (intent === 'edit') return stageSettings(settings);
    await apply(active, settings, { automatic: 'start' }).catch(() => undefined);
  }

  function start() {
    if (owner.signal.aborted) {
      owner = createProxyOwner();
      publish(snapshot.view.proxyState, {
        kind: 'loading',
        confirmed: snapshot.confirmed
      });
    }
    // Effect replay adopts the in-flight read and its original deadline.
    const active = owner;
    bootstrapRead ??= readPersistedProxyState().finally(() => {
      bootstrapRead = undefined;
    });
    const refresh = () => active.observeNetwork((network) => updateSystemNetwork(active, network));
    const network = DeviceEventEmitter.addListener('forumDefaultNetworkChanged', refresh);
    const focus = AppState.addEventListener('focus', refresh);
    void refresh();
    // Settings may arrive after the first network has already been superseded.
    const initial = bootstrapRead.then(async (settings) => {
      await active.networkConfirmation;
      return settings;
    });
    void restore(active, initial, 'startup').finally(active.finishStartup);
    const unregister = registerAppNetworkProxy(ensureNetworkProxyReady);
    return () => {
      active.retire();
      network.remove();
      focus.remove();
      if ('reads' in snapshot.connection) snapshot.connection.reads.abort();
      unregister();
    };
  }

  function readNetworkSettingsForEdit() {
    const active = currentOwner();
    return saves.run(null, async () => {
      await active.loaded;
      if (active.signal.aborted) return;
      if (!storageFailure(snapshot.connection)) return snapshot.view.proxyState;
      return restore(active, readPersistedProxyState(), 'edit');
    });
  }

  function commit(active: ProxyOwner, change: Change) {
    return saves.run(null, async () => {
      active.assertActive();
      await active.loaded;
      active.assertActive();
      const unreadable = storageFailure(snapshot.connection);
      let base = snapshot.view.proxyState;
      if (unreadable) {
        try {
          base = await readPersistedProxyState();
        } catch (error) {
          active.assertActive();
          if (!(error instanceof InvalidSavedNetworkProxyStateError)) throw error;
          if (unreadable.cause !== 'damaged') {
            publish(base, { ...unreadable, cause: 'damaged', error: DAMAGED_CONFIGURATION_MESSAGE });
            throw error;
          }
          // Only a reset confirmed for this exact failure may replace unreadable storage.
          if (change.kind !== 'mode' || change.reset !== unreadable) throw error;
        }
        active.assertActive();
      }

      const next = nextSettings(base, change);
      if (change.kind === 'mode' && needsVpnConfirmation(next)) {
        // A manual retry needs a fresh VPN observation before saving its choice.
        if (active.networkConfirmation) await active.networkConfirmation;
        else if (snapshot.systemNetwork?.type === 'unknown')
          await active.observeNetwork((network) => {
            if (network) publish(snapshot.view.proxyState, snapshot.connection, network);
          });
        active.assertActive();
        if (activeNetworkRoute(next, snapshot.systemNetwork?.type) === undefined)
          throw new Error(NETWORK_UNCONFIRMED_MESSAGE);
      }
      if (change.kind === 'rollback') {
        if (next === base) return null;
        // The rejected candidate still owns storage, but no longer owns the
        // route. A VPN event may update the network, never activate it again.
        publish(base, {
          kind: 'failed',
          cause: 'unapplied',
          error: snapshot.view.applyError || '正在恢复原网络设置。',
          confirmed: snapshot.confirmed
        });
      }

      const parentTrace = change.kind === 'mode' ? change.trace : undefined;
      const trace = parentTrace ?? beginDiagnosticTrace('proxy', 'save', diagnosticProxyState(next));
      let saved: NetworkProxyState;
      try {
        saved = next === base && !unreadable ? base : await persistNetworkProxyState(next, active);
      } catch (error) {
        if (!parentTrace) finishDiagnosticTrace(trace, 'failure', { reason: 'storage_error' });
        throw error;
      }
      const fields = diagnosticProxyState(saved);
      markDiagnosticStage(trace, 'persist', { store: 'secure-store', ...fields });
      if (!parentTrace) finishDiagnosticTrace(trace, 'success', fields);
      if (needsVpnConfirmation(saved) && active.networkConfirmation) await active.networkConfirmation;
      if (active.signal.aborted) return null;

      // A VPN transition can complete while storage is writing. Decide whether the
      // current route is usable (and safe to restore) only after the write.
      const { connection, systemNetwork } = snapshot;
      const failure = connection.kind === 'failed' ? connection.cause : undefined;
      const changed =
        networkProxyApplyKey(base, systemNetwork?.type) !== networkProxyApplyKey(saved, systemNetwork?.type);
      if (change.kind === 'mode') {
        if (changed || failure) void apply(active, saved, { parentTrace });
        else if (saved !== base) publish(saved);
        if ('reads' in snapshot.connection) return null;
        // A matching VPN switch may still own the route. Join the current application
        // outside the save queue, including any network changes while it settles.
        return {
          applied: ensureNetworkProxyReady().then(() => snapshot.connection.kind),
          rollback:
            saved === base
              ? undefined
              : {
                  kind: 'rollback' as const,
                  expected: saved,
                  previous: base,
                  previousFailure: failure
                }
        };
      }

      if (change.kind === 'rollback') {
        if (!change.previousFailure) return { applied: apply(active, saved) };
        if (change.previousFailure === 'apply' && connection.kind === 'failed')
          publish(saved, { ...connection, cause: 'apply' });
        else stageSettings(saved);
        return null;
      }

      if (failure && failure !== 'apply') {
        stageSettings(saved);
        return null;
      }
      const editedId = change.kind === 'save' ? change.profile.id : change.kind === 'select' ? change.id : undefined;
      if (changed || (failure && saved.enabled && editedId === saved.activeId))
        return { applied: apply(active, saved) };
      if (saved !== base) publish(saved);
      return null;
    });
  }

  function setNetworkMode(mode: NetworkMode, endpoint?: string, forceDoh = false, options?: DohOptions) {
    const active = currentOwner();
    const reset = mode === 'system' ? snapshot.connection : undefined;
    return modes.run(null, async () => {
      active.assertActive();
      const trace = beginDiagnosticTrace('proxy', 'set-mode', { isEnabled: mode !== 'system' });
      try {
        const operation = await commit(active, { kind: 'mode', mode, endpoint, forceDoh, options, trace, reset });
        if (!operation) return finishDiagnosticTrace(trace, 'noop');
        const status = await operation.applied.catch(async (error) => {
          if (operation.rollback && !active.signal.aborted) {
            const rollback = await commit(active, operation.rollback).catch(() => undefined);
            await rollback?.applied.catch(() => undefined);
          }
          throw error;
        });
        finishDiagnosticTrace(trace, 'success', { state: status });
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
        throw error;
      }
    });
  }

  async function editProfiles(edit: ProfileEdit) {
    const active = currentOwner();
    if (edit.kind === 'save') {
      const [error] = Object.values(validateNetworkProxyProfile(edit.profile));
      if (error) throw new Error(error);
    }
    const operation = await commit(active, edit);
    active.assertActive();
    if (operation) await operation.applied;
  }

  function pendingConnection(active: ProxyOwner) {
    if (snapshot.connection.kind === 'applying') return snapshot.connection.settled;
    if ('reads' in snapshot.connection && needsVpnConfirmation(snapshot.view.proxyState))
      return active.networkConfirmation;
  }

  async function withReadyConnection<T>(send: (assertActive: () => void) => T | Promise<T>): Promise<T> {
    const active = currentOwner();
    // 请求排队后仍可能收到切网通知。等本次启动结束，再按发送时的线路决定是否放行。
    await active.loaded;
    active.assertActive();
    for (let pending = pendingConnection(active); pending; pending = pendingConnection(active)) {
      await withAbortableTimeout(pending, {
        signal: active.signal,
        canceledError: () => new Error(NETWORK_PROXY_RUNTIME_ENDED_MESSAGE)
      });
      active.assertActive();
    }
    const { message, reason } = snapshot.admission;
    if (!reason) return send(active.assertActive);
    const trace = beginDiagnosticTrace('proxy', 'guard', {
      isEnabled: snapshot.view.proxyState.enabled,
      hasProxy: Boolean(snapshot.view.activeProfile),
      state: snapshot.connection.kind
    });
    finishDiagnosticTrace(trace, 'blocked', { reason });
    throw Object.assign(new Error(message), { reason });
  }

  function ensureNetworkProxyReady() {
    return withReadyConnection(() => undefined);
  }

  const networkReads: NetworkReads = {
    // A queued browser read belongs to the route that admitted it.
    async signal() {
      if ('reads' in snapshot.connection && !pendingConnection(currentOwner())) return snapshot.connection.reads.signal;
      return withReadyConnection(() => {
        if (!('reads' in snapshot.connection)) throw new RequestCanceledError();
        return snapshot.connection.reads.signal;
      });
    },
    // Under DoH only an actual response can authorize browser fallback.
    allowWebViewFallback: (_url, trigger) => trigger === 'response' || snapshot.mode !== 'doh'
  };

  return {
    start,
    withReadyConnection,
    getSnapshot: () => snapshot.view,
    subscribe: listeners.subscribe,
    actions: {
      ensureNetworkProxyReady,
      networkReads,
      readCurrentNetworkProxyStatus: (): CurrentNetworkProxyStatus => ({
        mode: snapshot.mode,
        networkType: snapshot.systemNetwork?.type,
        applyKind: snapshot.connection.kind,
        blockMessage: snapshot.admission.message
      }),
      readNetworkSettingsForEdit,
      setNetworkMode,
      upsertProxyProfile: (input: Partial<NetworkProxyProfile>) =>
        editProfiles({ kind: 'save', profile: createNetworkProxyProfile(input) }),
      selectProxyProfile: (id: string) => editProfiles({ kind: 'select', id }),
      deleteProxyProfile: (id: string) => editProfiles({ kind: 'delete', id })
    }
  };
}
