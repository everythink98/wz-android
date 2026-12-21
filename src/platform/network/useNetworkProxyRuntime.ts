import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { buildProxyApplyFingerprint } from '@/domain/network/proxyScope';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { setDefaultAvatarFetcher } from '@/platform/media/avatarImages';
import { withNativeForumReadIntent } from './browserFetchIntent';
import { applyForegroundNetworkProxy, registerAppNetworkProxy } from './networkProxyAuthority';
import {
  cancelRequestTimeoutForFallback,
  prepareDeferredRequestToSend,
  prepareRequestToSend,
  RequestTimeoutError,
  uploadTransportFromInit,
  withAbortableTimeout,
  type Fetcher
} from './request';
import { sendUploadViaXhr } from './uploadTransport';
import { errorMessage } from './errors';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withNativeDiagnosticRequest
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import {
  activeNetworkProxyProfile,
  enabledNetworkProxyProfile,
  createEmptyNetworkProxyState,
  createNetworkProxyProfile,
  InvalidSavedNetworkProxyStateError,
  loadNetworkProxyState,
  MAX_NETWORK_PROXY_PROFILES,
  networkProxySummary,
  networkMode,
  networkProxyAdmission,
  removeNetworkProxyProfile,
  saveNetworkProxyState,
  validateNetworkProxyProfile,
  type NetworkProxyApplyStatus,
  type NetworkProxyProfile,
  type NetworkProxyState,
  type NetworkMode
} from './networkProxy';

type SettledApplyStatus = Extract<NetworkProxyApplyStatus, 'disabled' | 'applied'>;
type ProxyApplyPhase =
  | { kind: 'loading' | 'applying'; settled: Promise<void> }
  | { kind: SettledApplyStatus }
  | { kind: 'failed'; cause: 'storage' | 'damaged' | 'apply'; error: string };
type ProxySnapshot = {
  proxyState: NetworkProxyState;
  applyState: ProxyApplyPhase;
  confirmedState?: NetworkProxyState;
};
export type CurrentNetworkProxyStatus = {
  mode: NetworkMode;
  applyKind: ProxyApplyPhase['kind'];
  blockMessage: string;
};
const NETWORK_PROXY_LOAD_TIMEOUT_MS = 3_000;
const NETWORK_PROXY_RUNTIME_ENDED_MESSAGE = '代理运行时已结束';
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

function sameNetworkProxyProfile(left: NetworkProxyProfile, right: NetworkProxyProfile) {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.protocol === right.protocol &&
    left.host === right.host &&
    left.port === right.port &&
    left.username === right.username &&
    left.password === right.password
  );
}

function networkProxyApplyKey(state: NetworkProxyState) {
  return buildProxyApplyFingerprint(enabledNetworkProxyProfile(state));
}

function admission({ proxyState, applyState }: ProxySnapshot) {
  return networkProxyAdmission(proxyState, applyState.kind, applyState.kind === 'failed' ? applyState.error : '');
}

// React, WebView and request admission must observe the same persisted settings and native operation.
function createProxySession() {
  const listeners = createListenerSet();
  let owner = createProxyOwner();
  let bootstrapRead: Promise<NetworkProxyState> | undefined;
  let snapshot: ProxySnapshot = {
    proxyState: createEmptyNetworkProxyState(),
    applyState: { kind: 'loading', settled: owner.loaded }
  };
  function publish(changes: Partial<ProxySnapshot>) {
    snapshot = { ...snapshot, ...changes };
    listeners.notify();
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: listeners.subscribe,
    publish,
    currentOwner() {
      owner.assertActive();
      return owner;
    },
    restore() {
      if (owner.signal.aborted) {
        owner = createProxyOwner();
        publish({ applyState: { kind: 'loading', settled: owner.loaded } });
      }
      // Effect replay adopts the in-flight read and its original deadline.
      bootstrapRead ??= readPersistedProxyState().finally(() => {
        bootstrapRead = undefined;
      });
      return { owner, read: bootstrapRead };
    },
    readStatus: (): CurrentNetworkProxyStatus => ({
      mode: networkMode(snapshot.proxyState),
      applyKind: snapshot.applyState.kind,
      blockMessage: admission(snapshot).message
    })
  };
}

export function useNetworkProxyRuntime({
  notify,
  baseFetcher = fetch,
  decorateTransport
}: {
  notify: (message: string) => void;
  baseFetcher?: Fetcher;
  decorateTransport?: (transport: Fetcher) => Fetcher;
}) {
  const [session] = useState(createProxySession);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { proxyState, applyState, confirmedState } = snapshot;
  const notifyRef = useRef(notify);
  const [networkModeQueue] = useState(() => createKeyedSerialRunner<null>('after-reaction'));
  const [proxySaveQueue] = useState(() => createKeyedSerialRunner<null>());

  useEffect(() => {
    notifyRef.current = notify;
  }, [notify]);

  const applyStatus = applyState.kind;
  const applyError = applyState.kind === 'failed' ? applyState.error : '';
  const effectiveMode = confirmedState ? networkMode(confirmedState) : undefined;
  const loaded = applyStatus !== 'loading';
  const activeProfile = useMemo(() => activeNetworkProxyProfile(proxyState), [proxyState]);
  const summary = networkProxySummary(confirmedState ?? proxyState, applyError, effectiveMode);

  const applyPersistedProxyState = useCallback(
    (state: NetworkProxyState, parentTrace?: DiagnosticTrace, notifyOnFailure = false) => {
      const owner = session.currentOwner();
      const profile = enabledNetworkProxyProfile(state);
      const trace = parentTrace || beginDiagnosticTrace('proxy', 'apply', diagnosticProxyState(state));
      const ownsTrace = !parentTrace;
      markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'start' });
      const isCurrentApply = () => !owner.signal.aborted && session.getSnapshot().applyState === operation;
      const task = applyForegroundNetworkProxy(profile, owner.assertActive)
        .then(() => {
          const status: SettledApplyStatus = profile ? 'applied' : 'disabled';
          if (isCurrentApply()) session.publish({ applyState: { kind: status }, confirmedState: state });
          markDiagnosticStage(trace, 'apply', { channel: 'native', state: status });
          if (ownsTrace) finishDiagnosticTrace(trace, 'success', { state: status });
          return status;
        })
        .catch((error) => {
          const message = errorMessage(error);
          if (isCurrentApply()) {
            session.publish({ applyState: { kind: 'failed', cause: 'apply', error: message } });
            if (notifyOnFailure) notifyRef.current(message);
          }
          const reason = normalizeDiagnosticReason(error);
          markDiagnosticStage(trace, 'apply', { channel: 'native', state: 'failed', reason });
          if (ownsTrace) finishDiagnosticTrace(trace, 'failure', { state: 'failed', reason });
          throw error;
        });
      const operation: ProxyApplyPhase = {
        kind: 'applying',
        settled: task.then(
          () => undefined,
          () => undefined
        )
      };
      session.publish({ applyState: operation, proxyState: state });
      return task;
    },
    [session]
  );

  useLayoutEffect(() => {
    const { owner, read } = session.restore();
    const trace = beginDiagnosticTrace('proxy', 'load');
    const loadAndApply = async () => {
      let savedState: NetworkProxyState;
      try {
        savedState = await read;
      } catch (error) {
        if (owner.signal.aborted) {
          finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
          return;
        }
        const emptyState = createEmptyNetworkProxyState();
        const damaged = error instanceof InvalidSavedNetworkProxyStateError;
        const loadTimedOut = error instanceof RequestTimeoutError;
        const message = damaged
          ? '代理配置读取失败，保存的配置已损坏。请在“更多 → 网络设置”中选择“跟随系统”重置配置。'
          : loadTimedOut
            ? '代理配置读取超时，已阻止网络请求，请前往“更多”确认代理设置。'
            : '代理配置读取失败，已阻止网络请求，请重启 App 后重试。';
        session.publish({
          applyState: { kind: 'failed', cause: damaged ? 'damaged' : 'storage', error: message },
          proxyState: emptyState
        });
        notifyRef.current(message);
        markDiagnosticStage(trace, 'persist', { store: 'secure-store', state: 'failure' });
        finishDiagnosticTrace(trace, 'failure', { reason: loadTimedOut ? 'timeout' : 'storage_error' });
        return;
      }
      if (owner.signal.aborted) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      const fields = diagnosticProxyState(savedState);
      markDiagnosticStage(trace, 'persist', { store: 'secure-store', ...fields });
      finishDiagnosticTrace(trace, 'success', fields);
      await applyPersistedProxyState(savedState, undefined, true).catch(() => undefined);
    };
    void loadAndApply().finally(() => owner.finishStartup());
    return owner.retire;
  }, [applyPersistedProxyState, session]);

  const replaceProxyState = useCallback(
    (
      update: (current: NetworkProxyState) => NetworkProxyState,
      parentTrace?: DiagnosticTrace,
      options?: { resetInvalid?: boolean; retryActiveId?: string }
    ) => {
      const owner = session.currentOwner();
      return proxySaveQueue.run(null, async () => {
        owner.assertActive();
        await owner.loaded;
        owner.assertActive();
        const { proxyState: previous, applyState: apply } = session.getSnapshot();
        const unreadable = apply.kind === 'failed' && apply.cause !== 'apply';
        const base = unreadable
          ? await readPersistedProxyState().catch((error) => {
              if (options?.resetInvalid && error instanceof InvalidSavedNetworkProxyStateError) return previous;
              throw error;
            })
          : previous;
        owner.assertActive();
        const next = update(base);
        const retryActive =
          apply.kind === 'failed' && options?.retryActiveId != null && base.activeId === options.retryActiveId;
        if (next === base && !unreadable && !retryActive) {
          return { previous: base, applied: null, state: previous };
        }
        const trace = parentTrace || beginDiagnosticTrace('proxy', 'save', diagnosticProxyState(next));
        const ownsTrace = !parentTrace;
        let saved: NetworkProxyState;
        try {
          saved = next === base ? base : await persistNetworkProxyState(next, owner);
        } catch (error) {
          if (ownsTrace) finishDiagnosticTrace(trace, 'failure', { reason: 'storage_error' });
          throw error;
        }
        const fields = diagnosticProxyState(saved);
        markDiagnosticStage(trace, 'persist', { store: 'secure-store', ...fields });
        if (ownsTrace) finishDiagnosticTrace(trace, 'success', fields);
        if (owner.signal.aborted) return { previous: base, applied: null, state: saved };

        // Enqueue before releasing the save. A later edit may persist while native work is still pending.
        const requiresApply =
          session.getSnapshot().applyState.kind === 'failed' ||
          networkProxyApplyKey(previous) !== networkProxyApplyKey(saved);
        const applied = requiresApply ? applyPersistedProxyState(saved, parentTrace) : null;
        if (!applied) session.publish({ proxyState: saved });
        return { previous: base, applied, state: saved };
      });
    },
    [applyPersistedProxyState, proxySaveQueue, session]
  );

  const setNetworkMode = useCallback(
    (mode: NetworkMode) => {
      const owner = session.currentOwner();
      return networkModeQueue.run(null, async () => {
        owner.assertActive();
        const trace = beginDiagnosticTrace('proxy', 'set-mode', { isEnabled: mode !== 'system' });
        try {
          const result = await replaceProxyState(
            (state) => {
              if (mode === 'proxy' && !activeNetworkProxyProfile(state)) throw new Error('请先选择一个代理。');
              if (networkMode(state) === mode && session.getSnapshot().applyState.kind !== 'failed') return state;
              return { ...state, enabled: mode === 'proxy' };
            },
            trace,
            { resetInvalid: mode === 'system' }
          );
          if (!result.applied) {
            finishDiagnosticTrace(trace, 'noop');
            return;
          }
          try {
            const status = await result.applied;
            finishDiagnosticTrace(trace, 'success', { state: status });
          } catch (error) {
            if (!owner.signal.aborted) {
              const rollback = await replaceProxyState((current) => {
                if (current !== result.state) return current;
                return {
                  ...current,
                  enabled: result.previous.enabled && Boolean(activeNetworkProxyProfile(current))
                };
              }).catch(() => undefined);
              await rollback?.applied?.catch(() => undefined);
            }
            throw error;
          }
        } catch (error) {
          finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
          throw error;
        }
      });
    },
    [networkModeQueue, replaceProxyState, session]
  );

  const editProxyProfiles = useCallback(
    async (
      update: (current: NetworkProxyState) => NetworkProxyState,
      options?: { resetInvalid?: boolean; retryActiveId?: string }
    ) => {
      const owner = session.currentOwner();
      const result = await replaceProxyState(update, undefined, options);
      owner.assertActive();
      if (result.applied) await result.applied;
    },
    [replaceProxyState, session]
  );

  const upsertProxyProfile = useCallback(
    (input: Partial<NetworkProxyProfile>) => {
      try {
        session.currentOwner();
        const profile = createNetworkProxyProfile(input);
        const errors = validateNetworkProxyProfile(profile);
        if (Object.keys(errors).length) {
          throw new Error(Object.values(errors)[0] || '代理配置不正确');
        }
        return editProxyProfiles((latest) => {
          const existing = latest.profiles.find((item) => item.id === profile.id);
          const activeId = latest.activeId || profile.id;
          if (existing && sameNetworkProxyProfile(existing, profile) && activeId === latest.activeId) {
            return latest;
          }
          const profiles = existing
            ? latest.profiles.map((item) => (item.id === profile.id ? profile : item))
            : [...latest.profiles, profile];
          if (!existing && profiles.length > MAX_NETWORK_PROXY_PROFILES) {
            throw new Error('最多保存 10 个代理。');
          }
          return { ...latest, activeId, profiles };
        });
      } catch (error) {
        return Promise.reject(error);
      }
    },
    [editProxyProfiles, session]
  );

  const deleteProxyProfile = useCallback(
    (id: string) =>
      editProxyProfiles((current) =>
        current.profiles.some((profile) => profile.id === id) ? removeNetworkProxyProfile(current, id) : current
      ),
    [editProxyProfiles]
  );

  const selectProxyProfile = useCallback(
    (id: string) =>
      editProxyProfiles(
        (latest) =>
          !latest.profiles.some((profile) => profile.id === id) || latest.activeId === id
            ? latest
            : { ...latest, activeId: id },
        { retryActiveId: id }
      ),
    [editProxyProfiles]
  );

  const ensureNetworkProxyReady = useCallback(async () => {
    const owner = session.currentOwner();
    await withAbortableTimeout(
      async () => {
        owner.assertActive();
        while (true) {
          const waiting = session.getSnapshot().applyState;
          if (waiting.kind !== 'loading' && waiting.kind !== 'applying') break;
          await waiting.settled;
          owner.assertActive();
        }
        const current = session.getSnapshot();
        const { message, reason } = admission(current);
        if (!reason) return;
        const trace = beginDiagnosticTrace('proxy', 'guard', {
          isEnabled: current.proxyState.enabled,
          hasProxy: Boolean(activeNetworkProxyProfile(current.proxyState)),
          state: current.applyState.kind
        });
        finishDiagnosticTrace(trace, 'blocked', { reason });
        throw new Error(message);
      },
      { signal: owner.signal, canceledError: () => new Error(NETWORK_PROXY_RUNTIME_ENDED_MESSAGE) }
    );
  }, [session]);

  const defaultTransport = useMemo(
    () => (baseFetcher === fetch && decorateTransport ? decorateTransport(baseFetcher) : baseFetcher),
    [baseFetcher, decorateTransport]
  );

  const networkProxyFetcher: Fetcher = useCallback(
    async (input, init) => {
      const owner = session.currentOwner();
      await ensureNetworkProxyReady();
      owner.assertActive();
      const requestInit = Platform.OS === 'android' ? withNativeDiagnosticRequest(init) : init;
      const withReadIntent = withNativeForumReadIntent(input, requestInit);
      const uploadSpec = baseFetcher === fetch ? uploadTransportFromInit(withReadIntent) : undefined;
      if (uploadSpec) {
        const prepared = prepareDeferredRequestToSend(withReadIntent);
        const uploadTransport: Fetcher = (url, transportInit) =>
          sendUploadViaXhr(url, transportInit, uploadSpec, undefined, {
            onBeforeSend: () => {
              owner.assertActive();
              prepared.commitBeforeSend();
              cancelRequestTimeoutForFallback(withReadIntent);
            }
          });
        const dispatch = decorateTransport ? decorateTransport(uploadTransport) : uploadTransport;
        return dispatch(input, prepared.init);
      }
      const preparedInit = prepareRequestToSend(withReadIntent);
      return defaultTransport(input, preparedInit);
    },
    [baseFetcher, decorateTransport, defaultTransport, ensureNetworkProxyReady, session]
  );

  useLayoutEffect(() => registerAppNetworkProxy(ensureNetworkProxyReady), [ensureNetworkProxyReady]);
  useEffect(() => setDefaultAvatarFetcher(networkProxyFetcher), [networkProxyFetcher]);

  return {
    activeProfile,
    applyError,
    applyStatus,
    confirmedState,
    canResetDamagedConfiguration: applyState.kind === 'failed' && applyState.cause === 'damaged',
    effectiveMode,
    ensureNetworkProxyReady,
    loaded,
    networkProxyFetcher,
    proxyState,
    readCurrentNetworkProxyStatus: session.readStatus,
    summary,
    webViewBlockMessage: admission(snapshot).message,
    deleteProxyProfile,
    selectProxyProfile,
    setNetworkMode,
    upsertProxyProfile
  };
}
