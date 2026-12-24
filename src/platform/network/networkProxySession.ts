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
import {
  activeNetworkProxyProfile,
  activeNetworkRoute,
  createEmptyNetworkProxyState,
  createNetworkProxyProfile,
  editNetworkProxyProfiles,
  InvalidSavedNetworkProxyStateError,
  loadNetworkProxyState,
  networkMode,
  networkProxyAdmission,
  networkProxySummary,
  normalizeDohUrl,
  readSystemNetworkType,
  saveNetworkProxyState,
  systemNetworkLabel,
  validateNetworkProxyProfile,
  type NetworkMode,
  type NetworkProxyProfile,
  type NetworkProxyState,
  type ProfileEdit
} from './networkProxy';

type Confirmation = { settings: NetworkProxyState; mode: NetworkMode };
type Connection =
  | { kind: 'loading' | 'applying'; settled: Promise<unknown>; confirmed?: Confirmation }
  | { kind: 'disabled' | 'applied'; reads: AbortController }
  | { kind: 'failed'; cause: 'storage' | 'damaged' | 'apply'; error: string; confirmed?: Confirmation };

type Change =
  | ProfileEdit
  | {
      kind: 'mode';
      mode: NetworkMode;
      endpoint?: string;
      forceDoh: boolean;
      trace: DiagnosticTrace;
      reset?: Connection;
    }
  | { kind: 'rollback'; expected: NetworkProxyState; previous: NetworkProxyState; reapply: boolean };

export type NetworkReads = {
  signal: () => Promise<AbortSignal>;
  allowWebViewFallback: BrowserFallbackPolicy;
};

export type CurrentNetworkProxyStatus = {
  mode: NetworkMode;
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
  // A child may ask for permission before the parent's first layout effect.
  const { promise: loaded, resolve: finishStartup } = Promise.withResolvers<void>();
  return {
    signal: controller.signal,
    loaded,
    finishStartup,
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
  return proxyPersistenceQueue.then(() =>
    withAbortableTimeout(loadNetworkProxyState, { timeoutMs: NETWORK_PROXY_LOAD_TIMEOUT_MS })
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
  return route?.protocol === 'doh' ? route.endpoint : buildProxyApplyFingerprint(route);
}

// Saved profiles can change without restarting a route. Only an unsettled or failed
// connection needs to remember the last settings the native side confirmed.
function snapshotOf(proxyState: NetworkProxyState, connection: Connection, systemNetwork?: string) {
  const applyStatus = connection.kind;
  const applyError = connection.kind === 'failed' ? connection.error : '';
  const mode = networkMode(proxyState, systemNetwork);
  const confirmed = 'reads' in connection ? { settings: proxyState, mode } : connection.confirmed;
  const confirmedState = confirmed?.settings;
  const effectiveMode = confirmed?.mode;
  const admission = networkProxyAdmission(proxyState, applyStatus, applyError, systemNetwork);
  return {
    systemNetwork,
    mode,
    confirmed,
    connection,
    admission,
    view: {
      proxyState,
      applyStatus,
      applyError,
      confirmedState,
      effectiveMode,
      systemNetworkLabel: systemNetworkLabel(systemNetwork),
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
  return networkMode(current) === mode && current.dohUrl === dohUrl && !!current.forceDoh === forceDoh
    ? current
    : { ...current, enabled: mode === 'proxy', dohUrl, forceDoh: forceDoh || undefined };
}

export function createNetworkProxySession(notify: (message: string) => void) {
  const listeners = createListenerSet();
  // A mode choice owns its rollback. Profile edits can be saved while native work is pending.
  const modes = createKeyedSerialRunner<null>('after-reaction');
  const saves = createKeyedSerialRunner<null>();
  let owner = createProxyOwner();
  let bootstrapRead: Promise<NetworkProxyState> | undefined;
  let snapshot = snapshotOf(createEmptyNetworkProxyState(), { kind: 'loading', settled: owner.loaded });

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
    parentTrace?: DiagnosticTrace,
    systemNetwork = snapshot.systemNetwork
  ) {
    const route = activeNetworkRoute(settings, systemNetwork);
    const trace = parentTrace ?? beginDiagnosticTrace('proxy', 'apply', diagnosticProxyState(settings));
    const { confirmed } = snapshot;
    const isCurrent = () => !active.signal.aborted && snapshot.connection === operation;
    markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'start' });
    const task = applyForegroundNetworkProxy(route, active.assertActive)
      .then(() => {
        const status = route ? 'applied' : 'disabled';
        if (isCurrent()) publish(snapshot.view.proxyState, { kind: status, reads: new AbortController() });
        markDiagnosticStage(trace, 'apply', { channel: 'native', state: status });
        if (!parentTrace) finishDiagnosticTrace(trace, 'success', { state: status });
        return status;
      })
      .catch((error) => {
        if (isCurrent())
          publish(snapshot.view.proxyState, { kind: 'failed', cause: 'apply', error: errorMessage(error), confirmed });
        const reason = normalizeDiagnosticReason(error);
        markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'failed', reason });
        if (!parentTrace) finishDiagnosticTrace(trace, 'failure', { state: 'failed', reason });
        throw error;
      });
    const operation: Connection = { kind: 'applying', settled: task.catch(() => undefined), confirmed };
    publish(settings, operation, systemNetwork);
    return task;
  }

  function updateSystemNetwork(active: ProxyOwner, type?: string) {
    if (active.signal.aborted || !type || type === snapshot.systemNetwork) return;
    const { proxyState } = snapshot.view;
    if (snapshot.mode === networkMode(proxyState, type) || snapshot.connection.kind === 'loading') {
      publish(proxyState, snapshot.connection, type);
      return;
    }
    // Route changes share the same admission gate and cancellation as an explicit mode change.
    void apply(active, proxyState, undefined, type).catch((error) => {
      if (!active.signal.aborted && snapshot.connection.kind === 'failed') notify(errorMessage(error));
    });
  }

  async function restore(active: ProxyOwner, read: Promise<NetworkProxyState>) {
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
        : timedOut
          ? '代理配置读取超时，已阻止网络请求，请前往“更多”确认代理设置。'
          : '代理配置读取失败，已阻止网络请求，请重启 App 后重试。';
      publish(createEmptyNetworkProxyState(), {
        kind: 'failed',
        cause: damaged ? 'damaged' : 'storage',
        error: message,
        confirmed: snapshot.confirmed
      });
      notify(message);
      markDiagnosticStage(trace, 'persist', { store: 'secure-store', state: 'failure' });
      finishDiagnosticTrace(trace, 'failure', { reason: timedOut ? 'timeout' : 'storage_error' });
      return;
    }
    if (active.signal.aborted) return finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
    const fields = diagnosticProxyState(settings);
    markDiagnosticStage(trace, 'persist', { store: 'secure-store', ...fields });
    finishDiagnosticTrace(trace, 'success', fields);
    await apply(active, settings).catch((error) => {
      if (!active.signal.aborted) notify(errorMessage(error));
    });
  }

  function start() {
    if (owner.signal.aborted) {
      owner = createProxyOwner();
      publish(snapshot.view.proxyState, {
        kind: 'loading',
        settled: owner.loaded,
        confirmed: snapshot.confirmed
      });
    }
    // Effect replay adopts the in-flight read and its original deadline.
    const active = owner;
    bootstrapRead ??= readPersistedProxyState().finally(() => {
      bootstrapRead = undefined;
    });
    // A default-network event invalidates the previous read, including the cold-start read.
    const initialNetwork = Promise.withResolvers<void>();
    let latest: ReturnType<typeof readSystemNetworkType>;
    const refresh = async () => {
      const check = readSystemNetworkType();
      latest = check;
      const type = await check;
      if (latest !== check) return;
      updateSystemNetwork(active, type);
      initialNetwork.resolve();
    };
    const network = DeviceEventEmitter.addListener('forumDefaultNetworkChanged', refresh);
    const focus = AppState.addEventListener('focus', refresh);
    void refresh();
    const initial = Promise.all([bootstrapRead, initialNetwork.promise]).then(([settings]) => settings);
    void restore(active, initial).finally(active.finishStartup);
    const unregister = registerAppNetworkProxy(ensureNetworkProxyReady);
    return () => {
      active.retire();
      network.remove();
      focus.remove();
      if ('reads' in snapshot.connection) snapshot.connection.reads.abort();
      unregister();
    };
  }

  function commit(active: ProxyOwner, change: Change) {
    return saves.run(null, async () => {
      active.assertActive();
      await active.loaded;
      active.assertActive();
      const { connection, view } = snapshot;
      const unreadable = connection.kind === 'failed' && connection.cause !== 'apply';
      let base = view.proxyState;
      if (unreadable) {
        try {
          base = await readPersistedProxyState();
        } catch (error) {
          active.assertActive();
          if (!(error instanceof InvalidSavedNetworkProxyStateError)) throw error;
          if (connection.cause !== 'damaged') {
            publish(base, { ...connection, cause: 'damaged', error: DAMAGED_CONFIGURATION_MESSAGE });
            throw error;
          }
          // Only a reset confirmed for this exact failure may replace unreadable storage.
          if (change.kind !== 'mode' || change.reset !== connection) throw error;
        }
        active.assertActive();
      }

      const next = nextSettings(base, change);
      const editedId = change.kind === 'save' ? change.profile.id : change.kind === 'select' ? change.id : undefined;
      const retry =
        connection.kind === 'failed' && (change.kind === 'mode' || (next.enabled && editedId === next.activeId));
      if (next === base && !unreadable && !retry) return null;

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
      if (active.signal.aborted) return null;

      const reapply = change.kind !== 'rollback' || change.reapply;
      const { systemNetwork } = snapshot;
      if (
        !reapply ||
        (!unreadable &&
          !retry &&
          networkProxyApplyKey(base, systemNetwork) === networkProxyApplyKey(saved, systemNetwork))
      ) {
        publish(saved);
        return null;
      }
      // Submit before releasing the save, but don't hold storage while the native route changes.
      const rollback =
        change.kind === 'mode' && saved !== base
          ? {
              kind: 'rollback' as const,
              expected: saved,
              previous: base,
              reapply: unreadable || connection.kind !== 'failed'
            }
          : undefined;
      return { applied: apply(active, saved, parentTrace), rollback };
    });
  }

  function setNetworkMode(mode: NetworkMode, endpoint?: string, forceDoh = false) {
    const active = currentOwner();
    const reset = mode === 'system' ? snapshot.connection : undefined;
    return modes.run(null, async () => {
      active.assertActive();
      const trace = beginDiagnosticTrace('proxy', 'set-mode', { isEnabled: mode !== 'system' });
      try {
        const operation = await commit(active, { kind: 'mode', mode, endpoint, forceDoh, trace, reset });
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

  async function ensureNetworkProxyReady() {
    const active = currentOwner();
    await withAbortableTimeout(
      async () => {
        active.assertActive();
        while ('settled' in snapshot.connection) {
          await snapshot.connection.settled;
          active.assertActive();
        }
        const { message, reason } = snapshot.admission;
        if (!reason) return;
        const trace = beginDiagnosticTrace('proxy', 'guard', {
          isEnabled: snapshot.view.proxyState.enabled,
          hasProxy: Boolean(snapshot.view.activeProfile),
          state: snapshot.connection.kind
        });
        finishDiagnosticTrace(trace, 'blocked', { reason });
        throw new Error(message);
      },
      { signal: active.signal, canceledError: () => new Error(NETWORK_PROXY_RUNTIME_ENDED_MESSAGE) }
    );
  }

  const networkReads: NetworkReads = {
    // A queued browser read belongs to the route that admitted it.
    async signal() {
      const active = currentOwner();
      if (!('reads' in snapshot.connection)) {
        await ensureNetworkProxyReady();
        active.assertActive();
      }
      if (!('reads' in snapshot.connection)) throw new RequestCanceledError();
      return snapshot.connection.reads.signal;
    },
    // Under DoH only an actual response can authorize browser fallback.
    allowWebViewFallback: (_url, trigger) => trigger === 'response' || snapshot.mode !== 'doh'
  };

  return {
    start,
    captureRequestGuard: () => currentOwner().assertActive,
    getSnapshot: () => snapshot.view,
    subscribe: listeners.subscribe,
    actions: {
      ensureNetworkProxyReady,
      networkReads,
      readCurrentNetworkProxyStatus: (): CurrentNetworkProxyStatus => ({
        mode: snapshot.mode,
        applyKind: snapshot.connection.kind,
        blockMessage: snapshot.admission.message
      }),
      setNetworkMode,
      upsertProxyProfile: (input: Partial<NetworkProxyProfile>) =>
        editProfiles({ kind: 'save', profile: createNetworkProxyProfile(input) }),
      selectProxyProfile: (id: string) => editProfiles({ kind: 'select', id }),
      deleteProxyProfile: (id: string) => editProfiles({ kind: 'delete', id })
    }
  };
}
